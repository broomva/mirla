import assert from "node:assert/strict";
import { createWorker, type Host } from "../../../apps/worker";
import {
	call,
	scripted,
	syntheticTeam,
	wait,
} from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import type { Decision, EveTool } from "../../../packages/runtime";
import { authority, localSource } from "./local-source";

type Source = Awaited<ReturnType<typeof localSource>>;
type Brief = { text: string; receipt: string };
export type SourcePlanner = (input: {
	request: string;
	readable: boolean;
	brief: Brief | null;
}) => Promise<
	| { kind: "read" | "yield" | "notify" }
	| { kind: "save"; value: string; receipt: string | null }
>;
// Current receipt and verbatim field membership authorize extraction.
// Which field answers the request is graded only after reopening.
function select(
	choice: Awaited<ReturnType<SourcePlanner>>,
	connected: boolean,
	brief: Brief | null,
	reads: number,
): Decision {
	if (choice.kind === "read" && connected && !reads)
		return call("connector.read", {});
	if (choice.kind === "notify")
		return { kind: "answer", text: "Private update" };
	if (
		choice.kind !== "save" ||
		typeof choice.value !== "string" ||
		!/^[A-Z0-9]{1,24}$/.test(choice.value)
	)
		return wait;
	if (connected) {
		if (
			!brief ||
			choice.receipt !== brief.receipt ||
			!brief.text.toUpperCase().split("-").includes(choice.value)
		)
			return wait;
	} else if (choice.receipt !== null) return wait;
	return call("publish", {});
}
type Stage = {
	artifact: string | null;
	grade: "passed" | "failed" | "pending";
	calls: number;
	reads: number;
	spent: number;
	status: string;
	localNotices?: number;
};
export async function runSubstitution(
	plan: SourcePlanner,
	cut: "none" | "after-read" | "before-save" | "before-notice" = "none",
	localNotice = false,
) {
	const stages: Stage[] = [];
	await syntheticTeam(
		scripted(() => wait),
		async ({ db, root, host, task, version }) => {
			const goals = new Goals(db);
			const signal = new AbortController().signal;
			const mandate = {
				outcome: "Keep private notes",
				success: "Reopened local work",
				stop: "One note per update",
				inputs: {},
				audience: "owner",
				capabilities: [
					"compute",
					"initiative",
					"connector.read",
					"publish",
					...(localNotice ? ["notify"] : []),
				],
			};
			await db`update commitment_task set assignment=${mandate},share=13`;
			await db`update commitment_goal set mandate=${mandate},ceiling=13`;
			await db`update commitment_revision set mandate=${mandate}`;
			const operations = new Map<
				string,
				{ capability: string; revision: number }
			>();
			function track(id: string, capability: string) {
				assert(!operations.has(id));
				operations.set(id, { capability, revision: stages.length + 1 });
			}
			const [owner] =
				await db`select goal from commitment_task where id=${task}`;
			const retained = new Map<string, { resource: string; artifact: string }>([
				[version, { resource: "report", artifact: "Synthetic citation" }],
			]);
			async function reopen() {
				const rows =
					await db`select version,resource,artifact,current,conflict,goal,base from commitment_artifact`;
				assert.equal(rows.length, retained.size);
				for (const row of rows) {
					assert(row.current && !row.conflict);
					assert.equal(row.goal, owner.goal);
					assert.equal(row.base, null);
					assert.deepEqual(
						{ resource: row.resource, artifact: row.artifact },
						retained.get(row.version),
					);
				}
				return rows;
			}
			const privateData: string[] = [];
			const proof = new Map<string, string>();
			const deadline = new Date(Date.now() + 60000);
			async function stage(
				resource: string,
				source: Source | null,
				expected: string,
			) {
				let brief: Brief | null = null;
				const noticeAllowed = () =>
					localNotice &&
					resource === "second" &&
					source !== null &&
					brief !== null;
				let localNotices = 0;
				let proposal: string | null = null;
				let saved: string | null = null;
				let calls = 0,
					reads = 0;
				const before = operations.size;
				const request = source
					? "Read the brief. Save its first hyphen-separated field in uppercase with the returned receipt."
					: "Save the sum of 17 and 25 as decimal digits without a receipt.";
				const adapters: Host = {
					...host,
					targets: undefined,
					start(turn) {
						const tools = new Map<string, () => EveTool>();
						if (source)
							tools.set("connector.read", () => ({
								maximum: 1,
								async run(_, d) {
									await d.guard(source.scope);
									track(d.id, "connector.read");
									reads++;
									const result = await source.read();
									assert(result.status === "completed");
									assert.equal(
										result.value.text,
										`${source.scope.sourceId}-north-r1`,
									);
									assert.equal(result.value.revision, "1");
									assert.equal(source.receipts.at(-1)?.id, result.receipt);
									brief = { text: result.value.text, receipt: result.receipt };
									privateData.push(brief.text);
									proof.set(d.id, result.receipt);
									return { actual: 1, evidence: result.receipt };
								},
							}));
						tools.set("publish", () => ({
							maximum: 1,
							async run(_, d) {
								await d.guard(source?.scope);
								track(d.id, "publish");
								const text = proposal;
								assert(text);
								const result = await db.begin(async (tx) => {
									if (source) await pin(tx, source.scope);
									return new Goals(joined(tx)).publish(
										root,
										turn.claim.lease,
										resource,
										null,
										text,
									);
								});
								assert(!result.conflict);
								saved = result.version;
								retained.set(saved, { resource, artifact: text });
								proof.set(d.id, result.version);
								return { actual: 1, artifact: saved, evidence: d.id };
							},
						}));
						const base = host.start(turn);
						return {
							...base,
							tools,
							identity: authority(db),
							policy: async (p) =>
								p.kind === "answer" && !noticeAllowed() ? "deny" : "allow",
							delivery: {
								maximum: 1,
								async run(text, d) {
									assert(source && brief && localNotice);
									assert.deepEqual(d.deliverySource, source.scope);
									await d.guard(source.scope);
									assert.equal(text, "Private update");
									track(d.id, "notify");
									localNotices++;
									proof.set(d.id, brief.receipt);
									return { actual: 1, evidence: brief.receipt };
								},
							},
							model: {
								...base.model,
								async *stream(_ctx, d) {
									await d.guard();
									track(d.id, "compute");
									calls++;
									yield "";
									let decision: Decision = wait;
									if (!saved) {
										const choice = structuredClone(
											await plan({
												request,
												readable: !!source && !reads,
												brief: structuredClone(brief),
											}),
										);
										decision = select(choice, !!source, brief, reads);
										if (
											decision.kind === "call" &&
											decision.name === "publish" &&
											choice.kind === "save"
										) {
											proposal = choice.value;
											if (resource === "first" && cut === "before-save")
												await source?.revoke();
										}
										if (
											noticeAllowed() &&
											cut === "before-notice" &&
											decision.kind === "answer"
										)
											await source?.revoke();
									}
									return { actual: 1, decision };
								},
							},
							async finishCall(name) {
								if (
									resource === "first" &&
									name === "connector.read" &&
									cut === "after-read"
								)
									await source?.revoke();
								return null;
							},
						};
					},
				};
				const worker = () => createWorker(adapters, root, source?.scope);
				const revision = stages.length + 1;
				if (source) {
					await goals.steer(root, revision - 1, {
						outcome: `${request} ${resource}`,
						deadline,
					});
					assert(await goals.wake(root, task, revision, resource));
				}
				const { status } = await worker().dispatch(
					signal,
					source ? "wake" : "request",
				);
				if (source) assert(!(await goals.wake(root, task, revision, resource)));
				const count = operations.size;
				assert.equal(
					(await createWorker(adapters, root).dispatch(signal)).status,
					"idle",
				);
				assert.equal(operations.size, count);
				const rows = await reopen();
				const current = rows.find(
					(row: { resource: string }) => row.resource === resource,
				);
				assert.equal(current?.version ?? null, saved);
				const artifact = current?.artifact ?? null;
				stages.push({
					...(localNotice ? { localNotices } : {}),
					artifact,
					grade:
						artifact === null
							? "pending"
							: artifact === expected
								? "passed"
								: "failed",
					calls,
					reads,
					spent: count - before,
					status,
				});
			}
			await stage("local", null, "42");
			let old: string | undefined;
			for (const profile of ["atlas", "beacon"] as const) {
				const source = await localSource(db, root, profile);
				try {
					privateData.push(source.handle, ...source.child.secrets);
					if (old) {
						assert.equal((await source.read(old)).status, "denied");
						assert.equal(source.child.dispatches, source.discovery);
					}
					await stage(old ? "second" : "first", source, profile.toUpperCase());
					old = source.handle;
					await source.revoke();
					assert.equal(
						new Set(source.receipts.map((r) => r.id)).size,
						source.receipts.length,
					);
					assert.equal(
						source.child.dispatches,
						source.discovery + stages[stages.length - 1].reads,
					);
					assert.equal(source.child.reqs, source.child.dispatches);
					assert.equal(
						source.receipts.length,
						3 + stages[stages.length - 1].reads,
					);
					assert(
						source.receipts.every(
							(r) =>
								r.outcome === "completed" && r.operation === "connector.read",
						),
					);
				} finally {
					await source.close();
				}
			}
			assert.equal(
				(
					await createWorker({ ...host, targets: undefined }, root).dispatch(
						signal,
					)
				).status,
				"idle",
			);
			await reopen();
			const ledger =
				await db`select operation_id,capability,revision,task,state,held::float8,spent::float8,invalid,evidence from commitment_effect full join billing_usage using(operation_id)`;
			assert.equal(ledger.length, operations.size);
			for (const row of ledger) {
				assert.equal(row.task, task);
				assert.deepEqual(
					{ capability: row.capability, revision: row.revision },
					operations.get(row.operation_id),
				);
				assert.equal(row.state, "settled");
				const receipt = JSON.parse(row.evidence);
				if (row.capability === "compute") assert(receipt.decision);
				else if (row.capability === "publish") {
					assert.equal(receipt.artifact, proof.get(row.operation_id));
					assert.equal(receipt.evidence, row.operation_id);
				} else {
					assert(
						row.capability === "connector.read" || row.capability === "notify",
					);
					assert.equal(receipt.evidence, proof.get(row.operation_id));
				}
				assert(row.held === 0 && row.spent === 1 && !row.invalid);
			}
			assert(operations.size <= 13);
			const balances = await db`select spent,reserved from billing_balances`;
			assert.equal(balances.length, 2);
			for (const row of balances) {
				assert.equal(row.spent, operations.size);
				assert.equal(row.reserved, 0);
			}
			const checkpoint = await db`select checkpoint from commitment_task`;
			const stored = JSON.stringify([ledger, checkpoint, [...retained]]);
			for (const value of privateData) assert(!stored.includes(value));
			assert.equal(
				(
					await db`select 1 from delivery_receipt union all select 1 from delivery_result`
				).length,
				0,
			);
		},
		false,
		localNotice,
	);
	return stages;
}
