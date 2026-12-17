import { expect, test } from "bun:test";
import { call, scripted } from "../../../apps/worker/handoff";
import {
	connect,
	type ModelReceipt,
	reconcileDialogue,
	withDialogue,
} from "./dialogue";

for (const scenario of [
	"answer",
	"twice",
	"yield",
	"correct",
	"withdraw",
	"revoke",
	"alter",
	"decision",
	"cost",
	"checkpoint",
	"read-pending",
	"read-invalid",
	"read-spent",
	"read-grant",
	"read-revision",
	"after-reservation",
]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`read disconnect: ${scenario}`,
		async () => {
			await withDialogue(
				async (s) => {
					const source = s.source;
					if (!source) throw Error("No itinerary");
					const question = "Check the itinerary";
					let calls = 0;
					const receipts = new Map<string, ModelReceipt>();
					const model = scripted(() => {
						throw Error("unexpected inference");
					});
					model.stream = async function* (ctx, d) {
						await d.guard();
						yield "";
						calls++;
						if (!ctx.evidence.length)
							return { actual: 1, decision: call("workspace.read", {}) };
						const [readEvidence] = ctx.evidence;
						const fact = JSON.parse(readEvidence).untrusted;
						expect(fact.text).toBe("Venue Hall B, 09:00 UTC.");
						receipts.set(d.id, {
							operation: d.id,
							profile: model.profile,
							readEvidence,
							history: JSON.parse(ctx.recent.at(-1) ?? "").dialogue,
							actual: scenario === "yield" ? 0 : 1,
							decision:
								scenario === "yield"
									? { kind: "yield", question: "Await request" }
									: { kind: "answer", text: fact.text },
						});
						throw Error("Synthetic disconnect");
					};
					const send = connect(s, model);
					await expect(send(1, question)).rejects.toThrow(
						"Unsettled dialogue turn",
					);
					await expect(send(1, question)).rejects.toThrow();
					const [proof] = receipts.values();
					const [read] =
						await s.db`select operation_id from commitment_effect where capability='workspace.read'`;
					const ledger = async () =>
						(
							await s.db`select count(*)::int as effects,sum(held)::int as held,sum(spent)::int as spent,
 count(*) filter(where state='pending')::int as pending,
 (select count(*)::int from delivery_receipt) as deliveries,
 (select count(*)::int from commitment_effect where capability='workspace.read') as reads from billing_usage`
						)[0];
					const before = {
						effects: 3,
						held: 1,
						spent: 1,
						pending: 1,
						deliveries: 0,
						reads: 1,
					};
					expect(await ledger()).toEqual(before);
					const resume = (lookup: Parameters<typeof reconcileDialogue>[2]) =>
						reconcileDialogue(s, 1, lookup);
					const pending = { status: "pending" } as const;
					for (const bad of [
						null,
						{ ...proof, readEvidence: undefined },
						{ ...proof, readEvidence: "{}" },
						{
							...proof,
							readEvidence: proof.readEvidence?.replace(
								read.operation_id,
								crypto.randomUUID(),
							),
						},
						{ ...proof, profile: "other" },
						{ ...proof, operation: read.operation_id },
						{ ...proof, history: [] },
						{ ...proof, actual: 2 },
						{ ...proof, decision: { kind: "answer" as const, text: "" } },
					]) {
						expect(await resume(async () => bad)).toEqual(pending);
					}
					expect(await ledger()).toEqual(before);
					const lookup = async (id: string) => receipts.get(id) ?? null;
					if (scenario === "twice") {
						const stopped = {
							...s,
							host: {
								...s.host,
								leaseMs: 250,
								start(): never {
									throw Error("Replacement stopped");
								},
							},
						};
						await expect(reconcileDialogue(stopped, 1, lookup)).rejects.toThrow(
							"Replacement stopped",
						);
						await s.db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.02) from commitment_task where fence is not null`;
						let attempts = 0;
						expect(
							await resume(async () => {
								attempts++;
								return {
									...proof,
									decision: { kind: "answer", text: "Different decision" },
								};
							}),
						).toEqual(pending);
						expect(attempts).toBe(1);
						expect(await ledger()).toEqual(before);
					}
					if (!["answer", "yield", "twice"].includes(scenario)) {
						let attempts = 0;
						expect(
							await resume(async (id) => {
								attempts++;
								if (scenario === "read-pending")
									await s.db`update billing_receipts set state='pending',spent=null where operation_id=${read.operation_id}`;
								if (scenario === "read-invalid")
									await s.db`update billing_receipts set invalid=true where operation_id=${read.operation_id}`;
								if (scenario === "read-spent")
									await s.db`update billing_receipts set spent=1 where operation_id=${read.operation_id}`;
								if (scenario === "read-grant")
									await s.db`update billing_receipts set grant_revision='other' where operation_id=${read.operation_id}`;
								if (scenario === "read-revision")
									await s.db`update commitment_effect set revision=2 where operation_id=${read.operation_id}`;
								if (scenario === "after-reservation") {
									// Change the receipt at reservation, after the final inspection.
									await s.db`create function invalidate_read() returns trigger language plpgsql as $$
 begin
 update billing_receipts set invalid=true where operation_id in
 (select operation_id from commitment_effect where capability='workspace.read');
 return new;
 end $$`;
									await s.db`create trigger invalidate_read after update of recovering on dialogue
 for each row when (new.recovering) execute function invalidate_read()`;
								}
								if (scenario === "withdraw") await source.withdraw();
								if (scenario === "correct") await source.correct();
								if (scenario === "revoke")
									await s.db`update identity_link set revoked_at=now() where link_id=${s.link}`;
								if (scenario === "alter")
									await s.db`update commitment_effect set evidence='{}' where operation_id=${read.operation_id}`;
								if (scenario === "decision")
									await s.db`update commitment_effect set evidence='{"decision":{"kind":"yield","question":"Wait"}}' where capability='compute' and evidence is not null`;
								if (scenario === "cost")
									await s.db`update billing_receipts set spent=0 where state='settled' and spent=1`;
								if (scenario === "checkpoint")
									await s.db`update commitment_task set checkpoint=checkpoint || '{"extra":true}'::jsonb where checkpoint is not null`;
								return lookup(id);
							}),
						).toEqual(pending);
						expect(attempts).toBe(1);
						if (scenario === "after-reservation")
							expect(
								await s.db`select from billing_receipts where operation_id=${read.operation_id} and invalid`,
							).toHaveLength(1);
						expect(
							await resume(async () => {
								attempts++;
								return proof;
							}),
						).toEqual(pending);
						expect(attempts).toBe(1);
						expect(await ledger()).toEqual({
							...before,
							spent:
								scenario === "cost" ? 0 : scenario === "read-spent" ? 2 : 1,
							...(scenario === "read-pending" ? { held: 2, pending: 2 } : {}),
						});
					} else {
						const results = await Promise.all([resume(lookup), resume(lookup)]);
						expect(
							results.filter((r) => r.status === "reconciled"),
						).toHaveLength(1);
						const recovered = results.find((r) => r.status === "reconciled");
						if (recovered?.status !== "reconciled")
							throw Error("Not reconciled");
						expect(recovered.result.events).toContain(
							"workspace.read.verified",
						);
						expect(recovered.result.readId).toBe(read.operation_id);
						const silent = scenario === "yield";
						expect(recovered.result.text).toBe(
							silent ? null : "Venue Hall B, 09:00 UTC.",
						);
						expect(recovered.result.grade).toBe("pending");
						expect((await send(1, question)).operation).toBe(
							recovered.result.operation,
						);
						expect(await resume(lookup)).toEqual({ status: "settled" });
						expect(await ledger()).toEqual({
							effects: silent ? 3 : 4,
							held: 0,
							spent: silent ? 1 : 2,
							pending: 0,
							reads: 1,
							deliveries: silent ? 0 : 1,
						});
					}
					expect(calls).toBe(2);
				},
				{ free: true, itinerary: true },
			);
		},
		20000,
	);
}
