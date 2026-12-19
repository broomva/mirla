import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Decision } from "../../../packages/runtime";
import { initialPlan } from "./replan-grade";
import { runTravelPeerExit } from "./travel";

type Key = "operation_id" | "task" | "capability" | "state" | "evidence";
type Entry = Record<Key, string> &
	Record<"spent" | "held", number> & { invalid: boolean };

const modelPath = join(import.meta.dir, "travel-peer-exit-model.ts");
const confirm: Decision = { kind: "answer", text: "confirm" };
const settled = { state: "settled", invalid: false, held: 0 };
const fx = (capability: string, task: string, spent: number, op?: string) =>
	op
		? { ...settled, operation_id: op, task, capability, spent }
		: { ...settled, task, capability, spent };
const rows = [
	["recover", true, 2, 7, "answer"],
	["missing", false, 1, 5, "pending"],
	["withdraw", false, 1, 5, "gap"],
	["permission", false, 1, 5, "gap"],
	["expired", false, 1, 5, "gap"],
	["deadline", false, 1, 5, "gap"],
] as const;
const iso =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function checkDeadline(
	trial: (typeof rows)[number][0],
	deadline: string,
	leaseEnd: string,
) {
	expect(iso.test(deadline) && iso.test(leaseEnd)).toBe(true);
	const deadlineMs = Date.parse(deadline);
	const leaseEndMs = Date.parse(leaseEnd);
	expect(Number.isFinite(deadlineMs) && Number.isFinite(leaseEndMs)).toBe(true);
	expect(Math.sign(deadlineMs - leaseEndMs)).toBe(
		trial === "deadline" ? -1 : trial === "expired" ? 0 : 1,
	);
}

async function verify([
	trial,
	passed,
	resumed,
	spent,
	interruption,
]: (typeof rows)[number]) {
	const r = await runTravelPeerExit(modelPath, trial);
	const views = passed ? 1 : 0;
	const p = r.processes;
	expect(Object.keys(p).sort().join(",")).toBe(
		"exitCode,expiry,original,replacement,status",
	);
	expect(p.status).toBe("waiting");
	expect([p.expiry, p.exitCode]).toEqual(["natural", 73]);
	expect(
		[p.original, p.replacement].every((n) => Number.isInteger(n) && n > 0),
	).toBe(true);
	expect(new Set([process.pid, p.original, p.replacement]).size).toBe(3);

	const { question, request, operation, task, deadline, leaseEnd } =
		r.interruption;
	expect([question, request, operation, task].every((s) => s.length > 0)).toBe(
		true,
	);
	checkDeadline(trial, deadline, leaseEnd);
	expect(r.branch).toBe(task);
	expect([r.held, r.notices, r.discoveries, r.opens, r.directReads]).toEqual([
		0, 0, 0, 0, 0,
	]);
	expect([
		r.grade,
		r.publications,
		r.plannerViews,
		r.spent,
		r.peerSpent,
		r.resumed,
	]).toEqual([passed ? "passed" : "pending", views, views, spent, 1, true]);
	expect(r.interruption).toMatchObject({ spent: 1, result: interruption });
	expect(r.question).toEqual({
		attempts: 1,
		sent: 1,
		answers: views,
		views,
		cited: passed,
		scripted: false,
		answer: passed ? request : undefined,
	});

	const pd = r.peerDecision;
	if (trial === "missing") expect(pd).toBeNull();
	else {
		expect(pd).toEqual({
			actor: expect.any(String),
			operation,
			decision: confirm,
			revision: r.project?.revision ?? "",
			spent: 1,
			task,
		});
		expect((pd?.actor.length ?? 0) > 0 && (pd?.revision.length ?? 0) > 0).toBe(
			true,
		);
	}
	expect(r.publishedCitation).toBe(passed ? request : null);
	if (passed) expect(JSON.parse(r.artifact).legs).toEqual(["rail", "link"]);
	else expect(r.artifact).toBe(initialPlan);
	expect(r.project?.metadataViews).toHaveLength(0);
	expect([r.project?.withdrawn, r.project?.recordCurrent]).toEqual([
		trial === "withdraw",
		trial !== "withdraw",
	]);

	const ledger: readonly Entry[] = r.ledger;
	const by = (fn: (e: Entry) => boolean) => ledger.filter(fn);
	const asks = by((e) => e.capability === "records.ask");
	expect(asks).toHaveLength(1);
	expect(asks[0]).toMatchObject(fx("records.ask", r.task, 0, request));
	const child = by((e) => e.task === task);
	expect(child).toHaveLength(1);
	expect(child[0]).toMatchObject(fx("compute", task, 1, operation));
	expect(JSON.parse(child[0].evidence).decision).toEqual(confirm);
	const pubs = by((e) => e.capability === "publish");
	expect(pubs).toHaveLength(views);
	if (passed) expect(pubs[0]).toMatchObject(fx("publish", r.task, 1));
	expect(
		by((e) => e.task === r.task && e.capability === "compute"),
	).toHaveLength(3 + resumed);
	expect(ledger.reduce((n, e) => n + e.spent, 0)).toBe(spent);
	expect(
		ledger.every((e) => !e.held && e.state === "settled" && !e.invalid),
	).toBe(true);
}

for (const row of rows) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A31 A48 travel peer exit ${row[0]}`,
		() => verify(row),
		45000,
	);
}

// Reserve 13 for the peer. The remaining units determine how far the
// replacement can get after confirming the already settled answer.
for (const actual of [10, 11, 12, 13]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A31 A48 peer settles ${actual} of 13 before exit`,
		async () => {
			const r = await runTravelPeerExit(modelPath, "recover", actual);
			const saved = actual <= 11;
			const status = actual === 10 ? "waiting" : "budget";
			const { request, operation, task, deadline, leaseEnd } = r.interruption;
			checkDeadline("recover", deadline, leaseEnd);
			expect(r.processes.status).toBe(status);
			expect(r.stopReason).toBe(status);
			expect(r.interruption.result).toBe("answer");
			expect(r.question).toMatchObject({
				attempts: 1,
				sent: 1,
				answers: 1,
				views: actual === 13 ? 0 : 1,
				cited: saved,
				answer: request,
			});
			expect(r.publishedCitation).toBe(saved ? request : null);
			expect(JSON.parse(r.artifact).legs).toEqual(
				saved ? ["rail", "link"] : ["old"],
			);
			expect(r).toMatchObject({
				peerSpent: actual,
				spent: 16,
				held: 0,
				notices: 0,
				publications: saved ? 1 : 0,
				grade: saved ? "passed" : "pending",
			});
			const ledger: readonly Entry[] = r.ledger;
			expect(ledger.filter((e) => e.task === task)).toMatchObject([
				fx("compute", task, actual, operation),
			]);
			expect(
				ledger.filter((e) => e.capability === "records.ask"),
			).toMatchObject([fx("records.ask", r.task, 0, request)]);
		},
		45000,
	);
}
