import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import { replyProcess, withdraw } from "./constraint-reply-worker";

export const lateCases = [
	"late-match",
	"late-missing",
	"late-wrong-version",
	"late-wrong-operation",
	"late-withdrawn",
	"late-repaired",
] as const;
export type LateCase = (typeof lateCases)[number];

// The sink remains authoritative. Each trusted signal has its own immutable
// observation, which can be missing or disagree with the stored receipt.
export async function prepareProof(db: SQL) {
	await db`create table reply_proof(signal text primary key,receipt jsonb not null)`;
	await db`create table reply_settlement(operation text not null)`;
	await db`create function count_reply_settlement() returns trigger language plpgsql as $$
 begin
 insert into reply_settlement values(new.operation_id);
 return new;
 end $$`;
	await db`create trigger reply_settled after update on billing_receipts for each row
 when (old.state='pending' and new.state='settled') execute function count_reply_settlement()`;
}

export async function lateReceipt(
	db: SQL,
	root: Execution,
	task: string,
	operation: string,
	base: string,
	mode: LateCase,
	inspect: (
		state: "pending" | "settled",
	) => Promise<{ spent: number; held: number }>,
) {
	const goals = new Goals(db);
	const idle = { status: "idle", lookups: [], claims: 0 };
	if (mode === "late-withdrawn") await withdraw(db);
	const rounds = mode === "late-repaired" ? 2 : 1;
	const history = [];
	const signals: string[] = [];
	for (let round = 1; round <= rounds; round++) {
		const signal = `receipt/${operation}/${round}`;
		const wrongVersion =
			mode === "late-wrong-version" ||
			(mode === "late-repaired" && round === 1);
		const wrongOperation = mode === "late-wrong-operation";
		const match = !wrongVersion && !wrongOperation && mode !== "late-missing";
		if (mode !== "late-missing") {
			const observed = await db`insert into reply_proof(signal,receipt)
 select ${signal},case when ${wrongVersion} then jsonb_set(to_jsonb(r),'{evidence}',to_jsonb(${base}::text))
 when ${wrongOperation} then jsonb_set(to_jsonb(r),'{operation_id}',to_jsonb(gen_random_uuid()::text))
 else to_jsonb(r) end from delivery_receipt r where operation_id=${operation} returning signal`;
			assert.equal(observed.length, 1);
		}
		// A readable receipt alone must not admit a turn.
		assert.deepEqual(await replyProcess(db, root, "recover"), idle);
		assert.deepEqual(await inspect("pending"), { spent: 7, held: 1 });
		const wake = () => goals.wake(root, task, 2, signal);
		assert.deepEqual((await Promise.all([wake(), wake()])).sort(), [
			false,
			true,
		]);
		// Join both disposable processes even if the first fails.
		const race = await Promise.allSettled([
			replyProcess(db, root, "recover"),
			replyProcess(db, root, "recover"),
		]);
		const results = race
			.map((entry) => {
				if (entry.status === "rejected") throw entry.reason;
				assert(entry.value);
				return entry.value;
			})
			.sort((a, b) => a.claims - b.claims);
		assert.deepEqual(results, [
			idle,
			{
				status: match ? "complete" : "uncertain",
				lookups: [operation],
				claims: 1,
			},
		]);
		signals.push(signal);
		for (const previous of signals) {
			assert.equal(await goals.wake(root, task, 2, previous), false);
		}
		assert.deepEqual(await replyProcess(db, root, "recover"), idle);
		const usage = await inspect(match ? "settled" : "pending");
		const settled = await db`select operation from reply_settlement`;
		assert.deepEqual([...settled], match ? [{ operation }] : []);
		history.push({
			operation: results[1].lookups[0],
			settlements: settled.length,
			...usage,
		});
	}
	return history;
}
