import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { discoveryRequest } from "../../../apps/worker/discovery-usage";
import { Billing } from "../../../packages/billing";
import { Events, envelope } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { bounded } from "./constraint-process";
import { withPickup } from "./discovery-fixture";

const childPath = `${import.meta.dir}/agent-usage-child.ts`;
const migration = `${import.meta.dir}/../../../apps/worker/migrations/022_discovery.sql`;

async function spawnChild(payload: object, expected: number) {
	const env = {
		PATH: process.env.PATH,
		MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
	};
	const child = Bun.spawn([process.execPath, "--no-env-file", childPath], {
		stdin: new Blob([JSON.stringify(payload)]),
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	return bounded(
		child,
		async () => {
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(code, stderr).toBe(expected);
			return {
				pid: child.pid,
				out: expected === 0 ? JSON.parse(stdout) : null,
			};
		},
		8000,
	);
}

for (const revoked of [false, true]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38/A31 process discovery usage / ${revoked ? "after-revocation" : "before-revocation"}`,
		() =>
			withPickup(true, false, 1, async (db, source, reopen) => {
				await db.file(migration);
				await db`create table observed(pid int not null, operation text not null, revision text not null)`;
				await db`create table discovery_usage(operation_id text primary key, usage jsonb not null)`;
				const [{ database }] = await db`select current_database() as database`;
				const [direct] = await db<
					Execution[]
				>`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'local' from identity_authority
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
				const key = randomBytes(32);
				const events = new Events(db, () => key);
				await events.book(source, {
					kind: "discovery",
					key: "pickup",
					resource: "holds",
					revision: null,
					cursor: 1,
					expiresAt: new Date(Date.now() + 180000),
					reason: "Keep pickup private.",
				});
				const change = {
					id: digest("East"),
					resource: "holds",
					version: 2,
					occurredAt: new Date(),
					parent: null,
				};
				await db`insert into snapshot values(${change.id},'East')`;
				const sig = createHmac("sha256", key)
					.update(envelope(source, change))
					.digest();
				const {
					wakes: [batch],
				} = await events.ingest(source, change, sig);
				const operationId = `discovery/${batch}`;
				const base = {
					database,
					source,
					direct,
					key: key.toString("hex"),
					operationId,
				};

				const crash = await spawnChild({ ...base, mode: "crash" }, 82);
				const [saved] =
					await db`select usage from discovery_usage where operation_id=${operationId}`;
				expect(saved?.usage).toEqual({
					...discoveryRequest(source, batch, 2, change.id, 1),
					actual: 1,
				});
				if (revoked) await db`update identity_source set active=false`;

				const recovery = await spawnChild({ ...base, mode: "reconcile" }, 0);
				expect(new Set([process.pid, crash.pid, recovery.pid]).size).toBe(3);
				expect(recovery.out).toEqual({
					pid: recovery.pid,
					reads: 0,
					lookups: 3,
					missing: "pending",
					mismatch: "pending",
					held: { state: "started", held: 1, spent: null },
					exact: "settled",
					replay: "settled",
					dispatch: revoked ? "denied" : "pending",
				});

				const fresh = await reopen();
				expect(
					await fresh`select pid,operation,revision from observed`,
				).toEqual([
					{ pid: crash.pid, operation: operationId, revision: change.id },
				]);
				expect(
					await fresh`select w.operation,w.revision,w.state,w.note,r.state as charge,r.spent::int,r.held::int,r.invalid
 from worker_discovery w join billing_usage r on w.operation=r.operation_id`,
				).toEqual([
					{
						operation: operationId,
						revision: change.id,
						state: "pending",
						note: null,
						charge: "settled",
						spent: 1,
						held: 0,
						invalid: false,
					},
				]);
				const { receipts, balances } = await new Billing(fresh).inspect(source);
				expect(receipts).toHaveLength(1);
				expect(
					balances
						.filter((b) => b.resource === "tokens")
						.map((b) => [b.kind, b.spent, b.reserved])
						.sort(),
				).toEqual([
					["person", 1, 0],
					["workspace", 1, 0],
				]);
				expect(await fresh`select * from local_effect`).toHaveLength(0);
				expect(await fresh`select * from proposal`).toHaveLength(0);
			}),
		20000,
	);
}
