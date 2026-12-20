import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import { attentionProcess } from "./attention-worker";
import { prepareProof } from "./constraint-late";
import type { accounting, followUp } from "./responsive-proof";

export const signalCases = [
	"exact",
	"missing",
	"wrong-operation",
	"wrong-version",
	"corrected",
] as const;
export type SignalCase = (typeof signalCases)[number];
type Ledger = Awaited<ReturnType<typeof accounting>>;

export async function lateSignals(
	db: SQL,
	input: Awaited<ReturnType<typeof followUp>>,
	task: string,
	operation: string,
	mode: SignalCase,
	audit: (lookups: number, missing: boolean) => Promise<Ledger>,
	initial: Ledger,
) {
	await prepareProof(db);
	const goals = new Goals(db);
	const direct = input.routes[0].execution;
	const request = () =>
		attentionProcess({ ...input, phase: "recover", ownerRecovery: "signal" });
	const wake = (signal: string) => goals.wake(direct, task, 1, signal);
	const history: (Ledger & {
		signal: string;
		operation: string;
		worker: "complete" | "uncertain";
		signaled: number;
		observed: number;
		settlements: number;
	})[] = [];
	let prior = initial;
	for (let round = 1; round <= (mode === "corrected" ? 2 : 1); round++) {
		const signal = `receipt/${operation}/${round}`;
		const wrongVersion =
			mode === "wrong-version" || (mode === "corrected" && round === 1);
		const match = mode === "exact" || round === 2;
		if (mode !== "missing") {
			const rows = await db`insert into reply_proof(signal,receipt)
 select ${signal},case when ${wrongVersion} then jsonb_set(to_jsonb(r),'{evidence}','"obsolete"'::jsonb)
 when ${mode === "wrong-operation"} then jsonb_set(to_jsonb(r),'{operation_id}',to_jsonb(gen_random_uuid()::text))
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
		const signaled = performance.now();
		assert.deepEqual((await Promise.all([wake(signal), wake(signal)])).sort(), [
			false,
			true,
		]);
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
		const worker = match ? "complete" : "uncertain";
		assert.deepEqual(statuses, ["idle", worker].sort());
		const observed = performance.now();
		const ledger = await audit(round, !match);
		assert.deepEqual(
			ledger.operations.filter((x) => x.operation_id !== operation),
			initial.operations.filter((x) => x.operation_id !== operation),
		);
		assert.equal(await wake(signal), false);
		assert.deepEqual(await request(), ["idle"]);
		assert.deepEqual(await audit(round, !match), ledger);
		const settlements = await db`select operation from reply_settlement`;
		assert.deepEqual([...settlements], match ? [{ operation }] : []);
		history.push({
			operation,
			signal,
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
