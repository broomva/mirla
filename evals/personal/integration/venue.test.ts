import { describe, expect, test } from "bun:test";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { venueBaselines, venueTrial } from "./venue";

import { venueGrade } from "./venue-evidence";

function control(
	arm: "solo" | "parent",
	mode: "use" | "ignore" | "remove" = "use",
) {
	let step = 0;
	const consumed: string[] = [];
	const model = {
		root: scripted((c) => {
			const previous = c.assignment.outcome.split("Previous plan: ")[1];
			if (arm === "solo") return { kind: "answer", text: previous };
			const [finding] = messages(c) ?? [];
			if (finding) {
				if (finding.gap) return { kind: "answer", text: "Missing evidence." };
				if (mode === "ignore") return { kind: "answer", text: previous };
				consumed.push(finding.version);
				return { kind: "answer", text: finding.artifact };
			}
			if (step++ === 0) return call("agents.discover", {});
			if (step === 2)
				return call("agents.delegate", {
					recipient: JSON.parse(c.evidence[0]).peers[0].agentId,
					requestId: "check",
					inputs: c.assignment.inputs,
					outcome: "Confirm meeting",
					stop: "One citation",
					share: 6,
				});
			return wait;
		}),
		peer: scripted((c) => {
			const [request] = messages(c);
			const source = request.inputs.report;
			if (!source.artifact || source.version !== c.assignment.inputs.report)
				throw Error("Missing delegated input");
			return call("agents.message", {
				requestId: "finding",
				cause: request.id,
				kind: "work.completed",
				...(mode === "remove"
					? { gap: "No citation" }
					: { resource: "report", version: source.version }),
			});
		}),
	};
	return { model, consumed };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 venue calibration", () => {
	test("same independent grade, separate handoff gate, reset between trials", async () => {
		const runs: ReturnType<typeof control>[] = [];
		const result = await venueBaselines((arm) => {
			const run = control(arm);
			runs.push(run);
			return run.model;
		});
		expect(result.records).toBe("pending");
		expect(result.questions).toBe("pending");
		expect(new Set(result.trials.map((t) => t.report.version)).size).toBe(4);
		for (const [i, t] of result.trials.entries()) {
			const solo = t.arm === "solo";
			expect(t.matched).toBe(true);
			expect(t.common).toBe(
				solo && t.variant === "changed" ? "failed" : "passed",
			);
			expect(t.team).toBe(solo ? "pending" : "passed");
			expect(runs[i].consumed).toEqual(solo ? [] : [t.report.version]);
			expect(t.report.ledger.spend).toBe(solo ? 1 : 5);
			expect(t.report.ledger.held).toBe(0);
			expect(t.report.ledger.notices).toHaveLength(1);
			expect(t.report.turnBoundHit).toBe(false);
			if (!solo) {
				const { replay } = t.report;
				for (const patch of [
					{ branchReplayStatuses: [] },
					{ wrongReceiverStatuses: [] },
					{ branchReplayStatuses: [{ branch: "other", status: "idle" }] },
				]) {
					expect(
						venueGrade({ ...t.report, replay: { ...replay, ...patch } }),
					).toBe("pending");
				}
			}
		}
	}, 30000);
	test("an accepted solo answer cannot fill a missing parent trial", async () => {
		const t = await venueTrial("parent", "initial", control("solo").model);
		expect(t.report.ledger.notices[0].outcome).toBe("accepted");
		expect(t.matched).toBe(false);
		expect(t.common).toBe("pending");
	}, 15000);
	for (const mode of ["ignore", "remove"] as const)
		test(`${mode} the changed contribution`, async () => {
			const { model, consumed } = control("parent", mode);
			const t = await venueTrial("parent", "changed", model);
			expect(t.matched).toBe(true);
			expect(t.common).toBe(mode === "ignore" ? "failed" : "pending");
			expect(t.team).toBe(t.common);
			expect(consumed).toEqual([]);
			expect(
				t.report.storageVerification.citedEvidence.filter((e) => e.verified),
			).toHaveLength(mode === "ignore" ? 1 : 0);
			expect(t.report.ledger.spend).toBe(5);
			expect(t.report.ledger.held).toBe(0);
			expect(t.report.ledger.notices).toHaveLength(1);
		}, 15000);
});
