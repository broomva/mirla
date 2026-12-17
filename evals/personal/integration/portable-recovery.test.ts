import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { call, scripted } from "../../../apps/worker/handoff";
import {
	connect,
	type ModelReceipt,
	reconcileDialogue,
	withDialogue,
} from "./dialogue";

for (const scenario of [
	"answer",
	"yield",
	"twice",
	"changed binding",
	"lost marker",
]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`Portable corrected read recovery: ${scenario}`,
		async () => {
			await withDialogue(
				async (s) => {
					const source = s.source;
					if (!source) throw Error("Missing source");
					const open = source.export;
					let exports = 0;
					source.export = async (id) => {
						exports++;
						return open(id);
					};
					let calls = 0;
					const receipts = new Map<string, ModelReceipt>();
					const model = scripted(() => {
						throw Error("Unexpected inference");
					});
					model.stream = async function* (ctx, d) {
						await d.guard();
						yield "";
						calls++;
						if (!ctx.evidence.length)
							return {
								actual: 1,
								decision: call("workspace.read", {
									revisionId: ctx.assignment.inputs.itinerary,
								}),
							};
						const feedback = ctx.recent.at(-2) ?? "";
						const { text } = JSON.parse(feedback).untrusted;
						if (calls === 2)
							return { actual: 1, decision: { kind: "answer", text } };
						receipts.set(d.id, {
							profile: model.profile,
							operation: d.id,
							actual: 1,
							history: JSON.parse(ctx.recent.at(-1) ?? "").dialogue,
							readEvidence: ctx.evidence[0],
							feedbackDigest: createHash("sha256")
								.update(feedback)
								.digest("hex"),
							decision:
								scenario === "yield"
									? { kind: "yield", question: "Wait" }
									: { kind: "answer", text },
						});
						throw Error("Synthetic adapter disconnected");
					};
					const send = connect(s, model);
					const first = await send(1, "Check");
					expect(first.text).toBe("Venue Hall B, 09:00 UTC.");
					await source.correct();
					await expect(send(2, "Check again")).rejects.toThrow(
						"Unsettled dialogue turn",
					);
					const [receipt] = receipts.values();
					if (!receipt) throw Error("Missing independent receipt");
					expect(receipt.history).toEqual([
						{ role: "user", text: "Check" },
						{ role: "assistant", text: first.text ?? "" },
						{ role: "user", text: "Check again" },
					]);
					const ledger = async () =>
						(
							await s.db`select sum(spent)::int as spent,sum(held)::int as held,
 (select count(*)::int from commitment_effect where capability='workspace.read') as reads,
 (select count(*)::int from delivery_receipt) as deliveries from billing_usage`
						)[0];
					const before = { spent: 5, held: 1, reads: 2, deliveries: 1 };
					expect(await ledger()).toEqual(before);
					const lookups: string[] = [];
					const pending = { status: "pending" } as const;
					expect(
						await reconcileDialogue(s, 2, async (id) => {
							lookups.push(id);
							return null;
						}),
					).toEqual(pending);
					expect(lookups).toEqual([receipt.operation]);
					expect(await ledger()).toEqual(before);
					if (scenario === "twice") {
						const stopped = {
							...s,
							host: {
								...s.host,
								leaseMs: 500,
								start(): never {
									throw Error("Replacement interrupted");
								},
							},
						};
						await expect(
							reconcileDialogue(
								stopped,
								2,
								async (id) => receipts.get(id) ?? null,
							),
						).rejects.toThrow("Replacement interrupted");
						const expired =
							await s.db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.02)
 from commitment_task t join dialogue d on d.execution=t.execution
 where d.session=${s.session} and d.turn=2 and d.recovering and t.fence is not null`;
						expect(expired).toHaveLength(1);
						const changed: string[] = [];
						expect(
							await reconcileDialogue(s, 2, async (id) => {
								changed.push(id);
								return {
									...receipt,
									decision: { kind: "answer", text: "Different reply" },
								};
							}),
						).toEqual(pending);
						expect(changed).toEqual([receipt.operation]);
						expect(await ledger()).toEqual(before);
					}
					const attempts: string[] = [];
					const resume = () =>
						reconcileDialogue(s, 2, async (id) => {
							attempts.push(id);
							if (scenario === "changed binding")
								await s.db`update dialogue set read_binding='changed' where turn=2`;
							if (scenario === "lost marker")
								await s.db`update commitment_effect set evidence='{}' where operation_id=${JSON.parse(receipt.readEvidence ?? "").id}`;
							return receipts.get(id) ?? null;
						});
					if (scenario === "changed binding" || scenario === "lost marker") {
						expect(await resume()).toEqual(pending);
						expect(attempts).toEqual([receipt.operation]);
						expect(await ledger()).toEqual(before);
					} else {
						const outcomes = await Promise.all([resume(), resume()]);
						const recovered = outcomes.filter((x) => x.status === "reconciled");
						expect(recovered).toHaveLength(1);
						const result = recovered[0].result;
						expect(result.readId).toBe(
							JSON.parse(receipt.readEvidence ?? "").id,
						);
						expect(result.events).toContain("workspace.read.verified");
						expect(result.events).toContain("model.reconciled");
						expect(result.text).toBe(
							scenario === "yield" ? null : "Venue Hall D, 11:30 UTC.",
						);
						expect(result.grade).toBe("pending");
						expect((await send(2, "Check again")).operation).toBe(
							result.operation,
						);
						const count = attempts.length;
						expect(await resume()).toEqual({ status: "settled" });
						expect(attempts).toHaveLength(count);
						const [saved] =
							await s.db`select d.feedback_digest,b.state,b.spent::int as cost from dialogue d join billing_usage b on b.operation_id=${receipt.operation} where d.session=${s.session} and d.turn=2`;
						expect(saved).toEqual({
							feedback_digest: receipt.feedbackDigest,
							state: "settled",
							cost: 1,
						});
						expect(await ledger()).toEqual({
							spent: 6,
							held: 0,
							reads: 2,
							deliveries: scenario === "yield" ? 1 : 2,
						});
					}
					expect(calls).toBe(4);
					expect(exports).toBe(4);
				},
				{ free: true, itinerary: true, portable: true },
			);
		},
		20000,
	);
}
