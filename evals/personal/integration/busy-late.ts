import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import { attentionProcess } from "./attention-worker";
import { prepareProof } from "./constraint-late";
import type { accounting, followUp } from "./responsive-proof";

// Each inner list is enqueued before a single owner claim.
const batches = {
	exact: [["exact"]],
	missing: [["missing"]],
	"wrong-operation": [["operation"]],
	"wrong-version": [["stale"]],
	corrected: [["stale"], ["exact"]],
	"stale-first": [["stale", "exact"]],
	"exact-first": [["exact", "stale"]],
	"double-exact": [["exact", "exact"]],
	"mismatch-only": [["operation", "stale"]],
	"missing-only": [["missing", "missing"]],
	"missing-exact": [["missing", "exact"]],
	"changed-revision": [["stale", "exact"]],
} as const;
export type SignalCase = keyof typeof batches;
export const signalCases = Object.keys(batches) as SignalCase[];
type Ledger = Awaited<ReturnType<typeof accounting>>;

export async function lateSignals(
	db: SQL,
	input: Awaited<ReturnType<typeof followUp>>,
	task: string,
	operation: string,
	mode: SignalCase,
	audit: (lookups: number, missing: boolean) => Promise<Ledger>,
	initial: Ledger,
	correction = "Recheck a different departure",
) {
	await prepareProof(db);
	const goals = new Goals(db);
	const direct = input.routes[0].execution;
	const request = () =>
		attentionProcess({ ...input, phase: "recover", ownerRecovery: "signal" });
	const revision = mode === "changed-revision" ? 2 : 1;
	const wake = (signal: string) => goals.wake(direct, task, revision, signal);
	await db`create table reply_claim(fence uuid primary key, task uuid, revision int, operation text, events jsonb)`;
	// An exact observation outside the claim must never establish a match.
	await db`insert into reply_proof select ${`receipt/${operation}/unused`},to_jsonb(r) from delivery_receipt r where operation_id=${operation}`;
	const history: (Ledger & {
		signal: string;
		claimed: string[];
		observations: readonly string[];
		revision: number;
		operation: string;
		worker: "complete" | "uncertain";
		signaled: number;
		observed: number;
		settlements: number;
	})[] = [];
	let prior = initial;
	let sequence = 0;
	for (const batch of batches[mode]) {
		const round = history.length + 1;
		const signals: string[] = [];
		const match = revision === 1 && batch.some((kind) => kind === "exact");
		for (const kind of batch) {
			const signal = `receipt/${operation}/${++sequence}`;
			signals.push(signal);
			if (kind === "missing") continue;
			const rows = await db`insert into reply_proof(signal,receipt)
 select ${signal},case when ${kind === "stale"} then jsonb_set(to_jsonb(r),'{evidence}','"obsolete"'::jsonb)
 when ${kind === "operation"} then jsonb_set(to_jsonb(r),'{operation_id}',to_jsonb(gen_random_uuid()::text))
 else to_jsonb(r) end from delivery_receipt r where operation_id=${operation} returning signal`;
			assert.equal(rows.length, 1);
		}
		// Availability alone and previously consumed signals cannot resume this task.
		for (const previous of history)
			assert.equal(await wake(previous.signal), false);
		assert.deepEqual(
			await attentionProcess({
				...input,
				phase: "recover",
				ownerRecovery: "exact",
			}),
			["idle"],
		);
		assert.deepEqual(await audit(round - 1, true), prior);
		if (revision === 2) {
			await goals.steer(direct, 1, {
				outcome: correction,
				deadline: new Date(Date.now() + 120000),
			});
			assert.equal(await goals.wake(direct, task, 1, signals[0]), false);
		}
		const signaled = performance.now();
		for (const signal of signals)
			assert.deepEqual(
				(await Promise.all([wake(signal), wake(signal)])).sort(),
				[false, true],
			);
		assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
			"denied",
		]);
		assert.deepEqual(await audit(round - 1, true), prior);
		const race = await Promise.allSettled([request(), request()]);
		const statuses = race
			.map((r) => {
				if (r.status === "rejected") throw r.reason;
				assert(r.value?.length === 1);
				return r.value[0];
			})
			.sort();
		const claims =
			await db`select fence,events,revision,operation,task from reply_claim where task=${task} and events->>0=${signals[0]}`;
		assert.equal(claims.length, 1);
		const [claim] = claims;
		assert.deepEqual(claim.events, signals);
		assert.equal(claim.revision, revision);
		assert.equal(claim.operation, operation);
		const rows = await db`select ev.event_id,case
 when p.receipt is null then 'missing'
 when p.receipt=to_jsonb(r) then 'exact'
 when p.receipt->>'operation_id'<>r.operation_id then 'operation'
 when p.receipt->>'evidence'<>r.evidence then 'stale'
 else 'unknown' end as observation
 from commitment_event ev left join reply_proof p on p.signal=ev.event_id
 join delivery_receipt r on r.operation_id=${operation}
 where ev.task=${task} and ev.revision=${revision} and ev.observed_by=${claim.fence} and ev.processed order by ev.enqueue_order`;
		assert.deepEqual(
			rows.map((r: { event_id: string }) => r.event_id),
			signals,
		);
		const observations = rows.map(
			(row: { observation: string }) => row.observation,
		);
		assert.deepEqual(observations, batch);
		const worker = match ? "complete" : "uncertain";
		assert.deepEqual(statuses, ["idle", worker].sort());
		const observed = performance.now();
		const ledger = await audit(round, !match);
		assert.deepEqual(
			ledger.operations.filter((x) => x.operation_id !== operation),
			initial.operations.filter((x) => x.operation_id !== operation),
		);
		for (const signal of signals) assert.equal(await wake(signal), false);
		assert.deepEqual(await request(), ["idle"]);
		assert.deepEqual(await audit(round, !match), ledger);
		const settlements = await db`select operation from reply_settlement`;
		assert.deepEqual([...settlements], match ? [{ operation }] : []);
		history.push({
			operation,
			signal: signals[0],
			claimed: claim.events,
			observations,
			revision,
			worker,
			signaled,
			observed,
			settlements: settlements.length,
			...ledger,
		});
		prior = ledger;
	}
	return history;
}
