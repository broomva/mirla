import { expect, test } from "bun:test";
import { scripted, wait } from "../../../apps/worker/handoff";
import { connect, reconcileDialogue, withDialogue } from "./dialogue";
import { prompts } from "./dialogue-grade";

for (const mode of ["resume", "yield", "revoke", "unknown"])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`expired model call requires a matching receipt before resuming once (${mode})`,
		async () => {
			await withDialogue(async (s) => {
				const { db } = s;
				const [{ database }] = await db`select current_database() as database`;
				await db`create table synthetic_model(id text primary key,receipt jsonb not null)`;
				const first = await connect(
					s,
					scripted(() => ({
						kind: "answer",
						text: "Room Juniper, 14:30 UTC.",
					})),
				)(1, prompts[0]);
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						`${import.meta.dir}/interrupt.ts`,
						database,
						s.session,
						mode,
					],
					{
						env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
						stdin: "ignore",
						stdout: "ignore",
						stderr: "inherit",
					},
				);
				const timeout = setTimeout(() => child.kill(), 7000);
				try {
					expect(await child.exited).toBe(86);
				} finally {
					clearTimeout(timeout);
					if (child.exitCode === null) child.kill();
				}
				const read = async (id: string) =>
					(await db`select receipt from synthetic_model where id=${id}`)[0]
						?.receipt ?? null;
				const state = async () =>
					(
						await db`select sum(held)::int as held,sum(spent)::int as spent,(select count(*)::int from delivery_receipt) as deliveries,count(*) filter(where state='started')::int as started from billing_usage`
					)[0];
				const before = await state();
				expect(before).toEqual({
					held: 1,
					spent: 1,
					deliveries: 1,
					started: 1,
				});
				await db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.01) from commitment_task where fence is not null`;
				let unexpected = 0;
				const send = connect(
					s,
					scripted(() => {
						unexpected++;
						throw Error("Unexpected inference");
					}),
				);
				for (const k of [2, 3, 1])
					await expect(send(k, prompts[k - 1])).rejects.toThrow();
				expect(unexpected).toBe(0);
				if (mode === "unknown") {
					expect(await reconcileDialogue(s, 2, read)).toEqual({
						status: "pending",
					});
					expect(await state()).toEqual(before);
					return;
				}
				if (mode === "revoke") {
					await expect(
						reconcileDialogue(s, 2, async (id) => {
							const proof = await read(id);
							await db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
							return proof;
						}),
					).rejects.toThrow("Dialogue no longer available");
					expect(await state()).toEqual(before);
					return;
				}
				for (const lookup of [
					async () => {
						throw Error("Lookup unavailable");
					},
					async (id: string) => ({
						...(await read(id)),
						decision: { kind: "answer", text: " " },
					}),
					async (id: string) => ({ ...(await read(id)), profile: "different" }),
					async (id: string) => {
						const proof = await read(id);
						proof.history[1].text = "Stale assistant history";
						return proof;
					},
					async () => null,
					async (id: string) => ({
						...(await read(id)),
						operation: first.operation,
					}),
					async (id: string) => ({ ...(await read(id)), actual: 2 }),
				]) {
					expect(await reconcileDialogue(s, 2, lookup)).toEqual({
						status: "pending",
					});
					expect(await state()).toEqual(before);
				}
				const results = await Promise.all([
					reconcileDialogue(s, 2, read),
					reconcileDialogue(s, 2, read),
				]);
				expect(results.map((r) => r.status).sort()).toEqual([
					"pending",
					"reconciled",
				]);
				const recovered = results.find((r) => r.status === "reconciled");
				if (!recovered) throw Error("Missing reconciliation");
				expect(recovered.result.events).toEqual([
					"history.opened",
					"model.reconciled",
					"worker.returned",
					"ledger.checked",
					mode === "yield" ? "silence.checked" : "delivery.opened",
				]);
				expect(recovered.result.grade).toBe(
					mode === "yield" ? "pending" : "passed",
				);
				const charges =
					await db`select b.operation_id,b.spent::int as spent,b.held::int as held,b.state from billing_usage b join synthetic_model m on b.operation_id=m.id`;
				expect(charges).toHaveLength(1);
				expect(charges[0]).toMatchObject({
					spent: 1,
					held: 0,
					state: "settled",
				});
				expect(await reconcileDialogue(s, 2, read)).toEqual({
					status: "settled",
				});
				const replay = await send(2, prompts[1]);
				expect(replay.operation).toBe(recovered.result.operation);
				expect(unexpected).toBe(0);
				expect(replay.text).toBe(
					mode === "yield" ? null : "Room Willow, 14:30 UTC.",
				);
				expect(await state()).toEqual({
					held: 0,
					spent: 2,
					deliveries: mode === "yield" ? 1 : 2,
					started: 0,
				});
				if (mode === "yield") return;
				const quiet = await connect(
					s,
					scripted(() => wait),
				)(3, prompts[2]);
				expect(quiet.grade).toBe("passed");
				expect(await state()).toEqual({
					held: 0,
					spent: 3,
					deliveries: 2,
					started: 0,
				});
			});
		},
		15000,
	);
