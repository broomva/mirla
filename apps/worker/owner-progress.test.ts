import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Goals } from "../../packages/commitments/goals";
import type { EveModel } from "../../packages/runtime";
import {
	call,
	messages,
	scripted,
	syntheticHost,
	syntheticTeam,
} from "./handoff";
import { createWorker, runBranch } from "./index";

const trials = [
	"complete",
	"correct",
	"cancel",
	"revoke",
	"peer-pause",
	"expiry",
	"incomplete",
	"isolation",
] as const;
async function exercise(trial: (typeof trials)[number]) {
	const signal = AbortSignal.timeout(20000);
	let recipient: string;
	let decisions = 0;
	await syntheticTeam(
		scripted((c) => {
			decisions++;
			return c.evidence.length
				? { kind: "answer", text: "Premature" }
				: call("agents.delegate", {
						recipient,
						requestId: "consult",
						inputs: c.assignment.inputs,
						outcome: c.assignment.outcome,
						stop: "One citation",
						share: 5,
					});
		}),
		async ({ db, peer, root, host, task, version }) => {
			if (!peer.agentId) throw Error("Missing peer");
			recipient = peer.agentId;
			const goals = new Goals(db);
			const bound = {
				...host,
				progressSession: "session",
				start(): never {
					throw Error("Read started a turn");
				},
			};
			const read = createWorker(bound, root);
			expect(
				(await createWorker(host, root).dispatch(signal, "request")).status,
			).toBe("waiting");
			expect(decisions).toBe(2);
			const [{ id, branch }] =
				await db`select id,branch from agent_event where kind='delegation.requested' and correlation=${task}`;
			expect(await read.ownerProgress(1)).toBeNull();
			const entered = Promise.withResolvers<string>();
			const release = Promise.withResolvers<void>();
			let calls = 0;
			const maximum = trial === "complete" ? 3 : 1;
			const model: EveModel = {
				profile: "synthetic",
				levels: new Map([["default", maximum]]),
				async *stream(c, d) {
					await d.guard();
					calls++;
					expect(messages(c)[0].id).toBe(id);
					yield "Private peer text";
					entered.resolve(d.id);
					await release.promise;
					return {
						actual: 1,
						decision: call("agents.message", {
							kind: "work.completed",
							cause: id,
							requestId: "done",
							resource: "report",
							version,
						}),
					};
				},
			};
			const runner = syntheticHost(db, model);
			const finished = runBranch(runner, peer, branch, 1, signal);
			const ledger = async () => [
				...(await db`select operation_id,state,spent,held from billing_usage order by operation_id`),
			];
			try {
				const operation = await Promise.race([entered.promise, finished]);
				const before = await ledger();
				expect(before).toHaveLength(4);
				expect(before.find((r) => r.operation_id === operation)).toMatchObject({
					state: "started",
					held: String(maximum),
				});
				const expected = {
					revision: 1,
					primary: "waiting",
					activity: "compute-started",
					resource: "tokens",
					held: maximum,
				} as const;
				expect(await read.ownerProgress(1)).toStrictEqual(expected);
				const [{ database }] = await db`select current_database() as database`;
				const reopened = new SQL({
					path: process.env.MIRLA_TEST_SOCKET,
					username: "synthetic",
					port: 5432,
					database,
				});
				try {
					const restarted = createWorker({ ...bound, db: reopened }, root);
					expect(await restarted.ownerProgress(1)).toStrictEqual(expected);
					expect(await reopened`select from commitment_event`).toHaveLength(0);
				} finally {
					await reopened.close();
				}
				expect(await createWorker(host, root).ownerProgress(1)).toBeNull();
				expect(await read.ownerProgress(2)).toBeNull();
				expect(await ledger()).toEqual(before);
				expect((await createWorker(host, root).dispatch(signal)).status).toBe(
					"idle",
				);
				if (trial === "isolation") {
					expect(
						await createWorker(bound, root, {
							...root,
							sourceId: "files",
							grantRevision: `${root.grantRevision}/source`,
						}).ownerProgress(1),
					).toBeNull();

					await db`insert into "user"(id,name,email,"emailVerified") values('other','Other','other@example.test',true)`;
					await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('other',now()+interval '1 day','other',now(),'other')`;
					for (const progressSession of ["other", "unknown", "", "session\0"]) {
						expect(
							await createWorker(
								{ ...bound, progressSession },
								root,
							).ownerProgress(1),
						).toBeNull();
					}
					expect(await createWorker(bound, peer).ownerProgress(1)).toBeNull();
					expect(
						await createWorker(bound, {
							...root,
							goalId: "other",
						}).ownerProgress(1),
					).toBeNull();
				}
				if (trial === "expiry") {
					const [{ lease_end }] =
						await db`select lease_end from commitment_task where id=${branch}`;
					await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${branch}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update commitment_task set lease_end=${lease_end} where id=${branch}`;

					for (const ms of [Date.now() + 120000, NaN]) {
						expect(
							await createWorker(
								{ ...bound, clock: () => new Date(ms) },
								root,
							).ownerProgress(1),
						).toBeNull();
					}
					await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('old',now()-interval '1 day','old',now(),'owner')`;
					expect(
						await createWorker(
							{ ...bound, progressSession: "old" },
							root,
						).ownerProgress(1),
					).toBeNull();
				}
				if (trial === "incomplete") {
					await db`insert into billing_receipts(operation_id,person_id,workspace_id,goal_id,grant_revision,resource,maximum,state)
 select 'unlinked',person_id,workspace_id,goal_id,grant_revision,resource,maximum,state from billing_receipts where operation_id=${operation}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`delete from billing_receipts where operation_id='unlinked'`;

					const [missing] =
						await db`delete from commitment_effect where operation_id=${operation} returning *`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`insert into commitment_effect ${db(missing)}`;

					await db`update commitment_effect set evidence='ambiguous' where operation_id=${operation}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update commitment_effect set evidence=null where operation_id=${operation}`;
					const [original] =
						await db`select evidence,operation_id from commitment_effect where capability='agents.delegate'`;
					await db`update commitment_effect set evidence=null where capability='agents.delegate'`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update commitment_effect set evidence=${original.evidence} where operation_id=${original.operation_id}`;

					await db`update commitment_effect set revision=2 where operation_id=${operation}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update commitment_effect set revision=1 where operation_id=${operation}`;
					await db`update agent_task set attempts=2 where task=${branch}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update agent_task set attempts=1 where task=${branch}`;
					await db`update agent_event set expires_at=now()-interval '1 minute' where id=${id}`;
					expect(await read.ownerProgress(1)).toBeNull();
					await db`update agent_event set expires_at=now()+interval '1 minute' where id=${id}`;
					expect(await read.ownerProgress(1)).toStrictEqual(expected);
				}
				let baseline = before;
				if (trial === "correct" || trial === "cancel") {
					await goals.steer(
						root,
						1,
						trial === "cancel"
							? "cancel"
							: {
									outcome: "Check another citation",
									deadline: new Date(Date.now() + 120000),
								},
					);
					baseline = await ledger();
					expect(await read.ownerProgress(1)).toBeNull();
					expect(await read.ownerProgress(2)).toBeNull();
				}
				if (trial === "peer-pause") {
					await db`update agent_identity set state='paused' where agent_id=${peer.agentId}`;
					expect(await read.ownerProgress(1)).toBeNull();
					expect((await goals.inspect(root)).status).toBe("active");
				}
				if (trial === "revoke") {
					await db`update identity_goal set state='revoked'`;
					expect(await read.ownerProgress(1)).toBeNull();
				}
				expect(await ledger()).toEqual(baseline);
			} finally {
				release.resolve();
				await Promise.allSettled([finished]);
			}
			const interrupted = [
				"correct",
				"cancel",
				"revoke",
				"peer-pause",
			].includes(trial);
			expect(await finished).toBe(interrupted ? "interrupted" : "complete");
			expect(await read.ownerProgress(1)).toBeNull();
			expect(
				await db`select from agent_event where cause is not null`,
			).toHaveLength(interrupted ? 0 : 1);
			expect(await db`select from delivery_receipt`).toHaveLength(0);
			expect(
				await db`select from commitment_effect where capability='notify'`,
			).toHaveLength(0);
			const settled = await ledger();
			expect(settled).toHaveLength(interrupted ? 4 : 5);
			expect(
				settled.every((x) => x.state === "settled" && Number(x.held) === 0),
			).toBe(true);
			expect(settled.reduce((n, x) => n + Number(x.spent), 0)).toBe(3);
			if (trial !== "revoke" && trial !== "peer-pause")
				expect(await runBranch(runner, peer, branch, 1, signal)).toBe("idle");
			expect(await ledger()).toEqual(settled);
			expect(decisions).toBe(2);
			expect(calls).toBe(1);
		},
	);
}
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"owner inspection during delegation",
	() => {
		for (const trial of trials) test(trial, () => exercise(trial), 30000);
	},
);
