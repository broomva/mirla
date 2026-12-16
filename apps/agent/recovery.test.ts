import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";

import type { Execution } from "../../packages/identity";
import type { Context, EveModel, Proof, Runtime } from "../../packages/runtime";
import { type Fixture, withFixture } from "./fixture";
import { type AgentHost, createAgent } from "./index";

function agentHost(
	{ db, identity }: Fixture,
	model: EveModel,
	lookup: Runtime["lookup"],
): AgentHost {
	return {
		db,
		clock: () => new Date(),
		key: () => new Uint8Array(32),
		leaseMs: 60000,
		start() {
			return {
				identity,
				profile: model.profile,
				model,
				policy: async () => "allow",
				lookup,
			};
		},
	};
}

async function inspect(billing: Billing, execution: Execution) {
	const { receipts, balances } = await billing.inspect(execution);
	return {
		balances,
		receipts: receipts.filter((r) => !r.operationId.startsWith("seed-skill:")),
	};
}
async function usageTotals(db: SQL, execution: Execution) {
	const [row] = await db`
		select coalesce(sum(held), 0)::int as held,
		       coalesce(sum(spent), 0)::int as spent
		from billing_usage
		where person_id = ${execution.personId}
		  and workspace_id = ${execution.workspaceId}
		  and goal_id = ${execution.goalId}
	`;
	return { held: Number(row.held), spent: Number(row.spent) };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Agent recovery and budget enforcement",
	() => {
		test("A31 interrupted model after guard holds pending charge until trusted yield proof", async () => {
			await withFixture(async (f) => {
				const signal = new AbortController().signal;
				const billing = new Billing(f.db);
				const goals = new Goals(f.db);
				const seen: Context[] = [];
				const lookedUp: string[] = [];
				let calls = 0;
				let operation = "";
				let trusted: Proof | null = null;

				const model: EveModel = {
					profile: "synthetic",
					levels: new Map([["default", 5]]),
					async *stream(context, dispatch) {
						calls++;
						seen.push(context);
						await dispatch.guard();
						operation = dispatch.id;
						yield "partial";
						throw new Error("Model interrupted after guard");
					},
				};
				const host = agentHost(f, model, async (id) => {
					lookedUp.push(id);
					return id === operation ? trusted : null;
				});

				const first = await createAgent(host, f.execution, f).dispatch(
					signal,
					"request",
				);
				expect(first.status).toBe("uncertain");
				expect(calls).toBe(1);
				expect(operation).not.toBe("");
				expect(seen).toHaveLength(1);
				expect(seen[0].resource).toBe("tokens");
				expect(seen[0].held).toBe(5);
				expect(seen[0].spent).toBe(0);
				expect(seen[0].capabilities).toContain("workspace.projects");

				const pending = await inspect(billing, f.execution);
				expect(pending.receipts).toHaveLength(1);
				expect(pending.receipts[0]).toMatchObject({
					operationId: operation,
					resource: "tokens",
					maximum: 5,
					state: "pending",
					spent: null,
					held: 5,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 5,
					spent: 0,
				});
				const pendingEffects = await f.db`
					select operation_id as "operationId", capability, evidence
					from commitment_effect
					where task = ${f.task} and operation_id not like 'seed-skill:%'
				`;
				expect(pendingEffects).toEqual([
					{ operationId: operation, capability: "compute", evidence: null },
				]);
				const [pendingTask] = await f.db`
					select state, reason, fence, lease_end
					from commitment_task
					where id = ${f.task}
				`;
				expect(pendingTask).toEqual({
					state: "waiting",
					reason: "uncertain",
					fence: null,
					lease_end: null,
				});

				expect(
					await goals.wake(f.execution, f.task, 1, "restart-missing-lookup"),
				).toBe(true);
				const missing = await createAgent(host, f.execution, f).dispatch(
					signal,
				);
				expect(missing.status).toBe("uncertain");
				expect(lookedUp).toEqual([operation]);
				expect(calls).toBe(1);
				const stillPending = await inspect(billing, f.execution);
				expect(stillPending.receipts).toHaveLength(1);
				expect(stillPending.receipts[0]).toMatchObject({
					operationId: operation,
					state: "pending",
					spent: null,
					held: 5,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 5,
					spent: 0,
				});
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and evidence is null`,
				).toHaveLength(1);

				const question = "Confirm recovered itinerary";
				trusted = {
					actual: 2,
					result: { decision: { kind: "yield", question } },
				};
				expect(
					await goals.wake(f.execution, f.task, 1, "restart-trusted-yield"),
				).toBe(true);
				const recovered = await createAgent(host, f.execution, f).dispatch(
					signal,
				);
				expect(recovered.status).toBe("waiting");
				expect(lookedUp).toEqual([operation, operation]);
				expect(calls).toBe(1);

				const settled = await inspect(billing, f.execution);
				expect(settled.receipts).toHaveLength(1);
				expect(settled.receipts[0]).toMatchObject({
					operationId: operation,
					resource: "tokens",
					maximum: 5,
					state: "settled",
					spent: 2,
					held: 0,
					released: 3,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 0,
					spent: 2,
				});
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and evidence is null`,
				).toHaveLength(0);
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and operation_id not like 'seed-skill:%'`,
				).toHaveLength(1);
				const [taskAfter] = await f.db`
					select state, reason, fence, lease_end, checkpoint
					from commitment_task
					where id = ${f.task}
				`;
				expect(taskAfter).toMatchObject({
					state: "waiting",
					reason: "waiting",
					fence: null,
					lease_end: null,
				});
				expect(taskAfter.checkpoint.questions).toEqual([question]);

				expect(
					(await createAgent(host, f.execution, f).dispatch(signal)).status,
				).toBe("idle");
				expect(calls).toBe(1);
				expect(lookedUp).toEqual([operation, operation]);
			});
		});

		test("A31 aborted model after guard holds pending charge until trusted failure proof", async () => {
			await withFixture(async (f) => {
				const controller = new AbortController();
				const signal = new AbortController().signal;
				const billing = new Billing(f.db);
				const goals = new Goals(f.db);
				const seen: Context[] = [];
				const lookedUp: string[] = [];
				let calls = 0;
				let operation = "";
				let retryOperation = "";
				let trusted: Proof | null = null;
				const failure = "Upstream stream dropped";
				const question = "Proceed after failure recovery";

				const model: EveModel = {
					profile: "synthetic",
					levels: new Map([["default", 5]]),
					async *stream(context, dispatch) {
						calls++;
						seen.push(context);
						await dispatch.guard();
						if (calls === 1) {
							operation = dispatch.id;
							controller.abort();
							throw new Error("Model aborted after guard");
						}
						retryOperation = dispatch.id;
						yield "";
						return {
							actual: 1,
							decision: { kind: "yield", question },
						};
					},
				};
				const host = agentHost(f, model, async (id) => {
					lookedUp.push(id);
					return id === operation ? trusted : null;
				});

				const first = await createAgent(host, f.execution, f).dispatch(
					controller.signal,
					"request",
				);
				expect(first.status).toBe("interrupted");
				expect(calls).toBe(1);
				expect(operation).not.toBe("");

				const pending = await inspect(billing, f.execution);
				expect(pending.receipts).toHaveLength(1);
				expect(pending.receipts[0]).toMatchObject({
					operationId: operation,
					resource: "tokens",
					maximum: 5,
					state: "pending",
					spent: null,
					held: 5,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 5,
					spent: 0,
				});
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and evidence is null`,
				).toHaveLength(1);
				const [pendingTask] = await f.db`
					select state, reason, fence, lease_end
					from commitment_task
					where id = ${f.task}
				`;
				expect(pendingTask).toEqual({
					state: "waiting",
					reason: "interrupted",
					fence: null,
					lease_end: null,
				});

				expect(
					await goals.wake(f.execution, f.task, 1, "restart-missing-lookup"),
				).toBe(true);
				const missing = await createAgent(host, f.execution, f).dispatch(
					signal,
				);
				expect(missing.status).toBe("uncertain");
				expect(lookedUp).toEqual([operation]);
				expect(calls).toBe(1);
				const stillPending = await inspect(billing, f.execution);
				expect(stillPending.receipts).toHaveLength(1);
				expect(stillPending.receipts[0]).toMatchObject({
					operationId: operation,
					state: "pending",
					spent: null,
					held: 5,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 5,
					spent: 0,
				});

				trusted = { actual: 2, result: { failure } };
				expect(
					await goals.wake(f.execution, f.task, 1, "restart-trusted-failure"),
				).toBe(true);
				const recovered = await createAgent(host, f.execution, f).dispatch(
					signal,
				);
				expect(recovered.status).toBe("waiting");
				expect(lookedUp).toEqual([operation, operation]);
				expect(calls).toBe(2);
				expect(retryOperation).not.toBe("");
				expect(retryOperation).not.toBe(operation);
				expect(seen).toHaveLength(2);
				expect(seen[1].recent).toContain(failure);
				expect(seen[1].unknown).toBe(0);
				expect(seen[1].spent).toBe(2);
				expect(seen[1].held).toBe(5);

				const settled = await inspect(billing, f.execution);
				expect(settled.receipts).toHaveLength(2);
				expect(
					settled.receipts.find((r) => r.operationId === operation),
				).toMatchObject({
					resource: "tokens",
					maximum: 5,
					state: "settled",
					spent: 2,
					held: 0,
					released: 3,
					invalid: false,
				});
				expect(
					settled.receipts.find((r) => r.operationId === retryOperation),
				).toMatchObject({
					resource: "tokens",
					maximum: 5,
					state: "settled",
					spent: 1,
					held: 0,
					released: 4,
					invalid: false,
				});
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 0,
					spent: 3,
				});
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and evidence is null`,
				).toHaveLength(0);
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and operation_id not like 'seed-skill:%'`,
				).toHaveLength(2);
				const [taskAfter] = await f.db`
					select state, reason, fence, lease_end, checkpoint
					from commitment_task
					where id = ${f.task}
				`;
				expect(taskAfter).toMatchObject({
					state: "waiting",
					reason: "waiting",
					fence: null,
					lease_end: null,
				});
				expect(taskAfter.checkpoint.questions).toEqual([question]);

				expect(
					(await createAgent(host, f.execution, f).dispatch(signal)).status,
				).toBe("idle");
				expect(calls).toBe(2);
				expect(lookedUp).toEqual([operation, operation]);
			});
		});

		test("A32 model maximum above budget is denied without work or holds", async () => {
			await withFixture(async (f) => {
				const signal = new AbortController().signal;
				const billing = new Billing(f.db);
				let calls = 0;
				let lookups = 0;

				const model: EveModel = {
					profile: "synthetic",
					levels: new Map([["default", 51]]),
					async *stream(_context, dispatch) {
						calls++;
						await dispatch.guard();
						yield "";
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "workspace.projects",
								input: "{}",
							},
						};
					},
				};
				const host = agentHost(f, model, async () => {
					lookups++;
					return null;
				});

				const before = await inspect(billing, f.execution);
				const result = await createAgent(host, f.execution, f).dispatch(
					signal,
					"request",
				);
				expect(result.status).toBe("budget");
				expect(calls).toBe(0);
				expect(lookups).toBe(0);

				const after = await inspect(billing, f.execution);
				expect(after.receipts).toEqual([]);
				expect(after.balances).toEqual(before.balances);
				const tokenBalances = after.balances.filter(
					(b) => b.resource === "tokens",
				);
				expect(tokenBalances.length).toBeGreaterThan(0);
				for (const balance of tokenBalances) {
					expect(balance.reserved).toBe(0);
					expect(balance.spent).toBe(0);
				}
				expect(await usageTotals(f.db, f.execution)).toEqual({
					held: 0,
					spent: 0,
				});
				expect(
					await f.db`select from commitment_effect where task = ${f.task} and operation_id not like 'seed-skill:%'`,
				).toHaveLength(0);
				const [task] = await f.db`
					select state, reason, fence, lease_end, checkpoint
					from commitment_task
					where id = ${f.task}
				`;
				expect(task).toMatchObject({
					state: "waiting",
					reason: "budget",
					fence: null,
					lease_end: null,
				});
				expect(JSON.parse(task.checkpoint.progress).pending).toBeUndefined();

				expect(
					(await createAgent(host, f.execution, f).dispatch(signal)).status,
				).toBe("idle");
				expect(calls).toBe(0);
				expect(lookups).toBe(0);
			});
		});
	},
);
