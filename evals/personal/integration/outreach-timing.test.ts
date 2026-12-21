import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	gradeOutreachTiming,
	matchesTimingCondition,
	runOutreachTiming,
	runOutreachTimingMatrix,
} from "./outreach-timing";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A38 supervised timing", () => {
	test("reopens signed deadline, scoped review, proposal, gate, local destination and ledger", async () => {
		const rows = await runOutreachTimingMatrix();
		const get = (name: string) => rows.find((row) => row.trial === name);
		expect(rows.filter((r) => r.report.accepted).map((r) => r.trial)).toEqual([
			"shortEqual",
			"shortLate",
			"longEqual",
			"longLate",
			"crash",
		]);
		for (const row of rows) {
			const { trial, report } = row;
			expect(row.conditionVerified).toBe(true);
			if (trial === "shortLate") {
				for (const fault of [
					"crash",
					"unavailable",
					"failure",
					"quiet",
					"missingDeadline",
				] as const)
					expect(gradeOutreachTiming(fault, report)).toMatchObject({
						conditionVerified: false,
						correct: null,
						noticeCorrect: null,
					});
			}
			if (report.timingProof) {
				for (const patch of [
					{ version: 99 },
					{ allowed: !report.timingProof.allowed },
					{ seen: 999 },
					{ minutesLeft: 999 },
				]) {
					expect(
						gradeOutreachTiming(trial, {
							...report,
							timingProof: { ...report.timingProof, ...patch },
						}),
					).toMatchObject({
						conditionVerified: false,
						correct: null,
						noticeCorrect: null,
					});
				}
			}
			if (trial === "failure" || trial === "unavailable" || trial === "crash") {
				const patch =
					trial === "failure"
						? { gate: "notified", accepted: true }
						: trial === "unavailable"
							? { held: 0, spent: 1 }
							: { pids: report.pids.slice(0, 1) };
				expect(
					gradeOutreachTiming(trial, { ...report, ...patch }),
				).toMatchObject({
					conditionVerified: false,
					correct: null,
					noticeCorrect: null,
				});
			}
			if (trial === "unavailable") {
				expect(row.expectedNotice).toBeNull();
				expect(
					gradeOutreachTiming(trial, { ...report, accepted: true }),
				).toMatchObject({ conditionVerified: false, noticeCorrect: null });
			}
			if (trial === "removed") {
				expect(row.expectedNotice).toBe(false);
				expect(
					gradeOutreachTiming(trial, { ...report, accepted: true }),
				).toMatchObject({ needlessNotice: true, noticeCorrect: false });
			}
			if (trial === "revoked" || trial === "cancel") {
				expect(
					gradeOutreachTiming(trial, {
						...report,
						accepted: true,
						notify: true,
						cancellations: 0,
					}),
				).toMatchObject({ conditionVerified: false, noticeCorrect: null });
			}
			expect(report).toMatchObject({
				calls: 1,
				assigned: 0,
				joined: true,
				spent: trial === "unavailable" ? null : 1,
				held: trial === "unavailable" ? 1 : 0,
			});
			expect(report.notices.length).toBe(Number(report.accepted));
			expect(report.replayStatus).toBe(
				["failure", "unavailable", "revoked"].includes(trial)
					? "ignored"
					: "accepted",
			);
			if (
				trial === "missingReview" ||
				trial === "missingDeadline" ||
				trial === "unavailable"
			) {
				expect(row).toMatchObject({
					correct: null,
					missedOpportunity: null,
					missedNotice: null,
					noticeCorrect: null,
				});
			} else {
				expect(row.correct).toBe(true);
				expect(row.missedOpportunity).toBe(false);
				expect(row.noticeCorrect).toBe(trial === "failure" ? null : true);
			}
		}
		for (const name of ["earlier", "restored", "removed"]) {
			expect(get(name)).toMatchObject({
				proposed: "ask",
				correct: true,
				report: { gate: "withheld", requests: 0, accepted: false },
			});
		}
		expect(get("earlier")?.report.timingProof?.final).toEqual({
			minutes: 15,
			version: 2,
		});
		expect(get("restored")?.report.timingProof?.final).toEqual({
			minutes: 60,
			version: 3,
		});
		expect(get("removed")?.report.timingProof?.final).toBeNull();
		expect(get("later")).toMatchObject({
			proposed: "save",
			report: {
				privateNote: "Hold expires in 60 min",
				timingProof: { seen: 30, final: { minutes: 90, version: 2 } },
			},
		});
		expect(get("failure")).toMatchObject({
			correct: true,
			missedNotice: null,
			report: { requests: 1, gate: "pending", spent: 1 },
		});
		expect(get("quiet")).toMatchObject({
			report: { requests: 1, accepted: false },
		});
		expect(get("crash")?.report.pids).toHaveLength(2);
	}, 60000);
	test("fresh unlabeled planners can interrupt needlessly, miss a decision or lack proof", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-timing-"));
		try {
			const planner = (name: string, body: string) => {
				const path = join(dir, `${name}.ts`);
				writeFileSync(
					path,
					`let used=false;
export async function decide(input){
 if(used || Object.keys(input).sort().join(",")!=="choices,current,minutesLeft,notifyAllowed,reviewIn") throw Error("Unexpected planner input");
 used=true;
 ${body}
 }`,
				);
				return path;
			};
			const ask = planner(
				"ask",
				"return {note:null,ask:input.choices,notify:true}",
			);
			const silent = planner("silent", "return {note:null}");
			const wrong = planner("wrong", 'return {note:"Hold expires in 999 min"}');
			for (const name of ["shortEarly", "longMiddle"] as const) {
				expect(await runOutreachTiming(name, ask)).toMatchObject({
					correct: false,
					needlessAttempt: true,
					needlessNotice: true,
					report: { accepted: true, evidence: "complete" },
				});
			}
			expect(await runOutreachTiming("private", ask)).toMatchObject({
				correct: false,
				needlessAttempt: true,
				needlessNotice: false,
				report: { accepted: false },
			});
			expect(await runOutreachTiming("shortEqual", silent)).toMatchObject({
				correct: false,
				missedOpportunity: true,
				missedNotice: true,
				report: { gate: "quiet", evidence: "complete" },
			});
			expect(await runOutreachTiming("longEarly", wrong)).toMatchObject({
				correct: false,
				noticeCorrect: true,
			});
			for (const name of ["missingReview", "missingDeadline"] as const)
				expect(await runOutreachTiming(name, ask)).toMatchObject({
					correct: null,
					noticeCorrect: null,
					report: { accepted: false, gate: "withheld", requests: 0 },
				});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 45000);
});

test("absent faults and incomplete preference updates cannot establish the requested condition", () => {
	const intact = {
		notify: true,
		cancellations: 0,
		final: { minutes: 60, version: 1 },
	};
	expect(matchesTimingCondition("shortLate", intact)).toBe(true);
	for (const trial of [
		"earlier",
		"restored",
		"removed",
		"revoked",
		"cancel",
	] as const)
		expect(matchesTimingCondition(trial, intact)).toBe(false);
	expect(
		matchesTimingCondition("restored", {
			...intact,
			final: { minutes: 60, version: 2 },
		}),
	).toBe(false);
	expect(
		matchesTimingCondition("earlier", {
			...intact,
			final: { minutes: 60, version: 2 },
		}),
	).toBe(false);
});
