import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type { DiscoveryUsage } from "../../../apps/worker/discovery-usage";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { bounded } from "./constraint-process";
import type { IntegratedDayReport } from "./integrated-day-types";

export type DayProof = "missing" | "mismatch" | "exact" | "revoked" | "zero";
type Session = {
	database: string;
	direct: Execution;
	source: Execution;
	proof: DayProof;
	hex: string;
};

function connect(database: string, path = process.env.MIRLA_TEST_SOCKET) {
	assert(
		path &&
			/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path) &&
			/^intday_[a-f0-9]{32}$/.test(database),
		"Disposable local database required",
	);
	return new SQL({ path, database, username: "synthetic", port: 5432 });
}

async function confirm({
	database,
	direct,
	source,
	proof,
	hex,
	operationId,
}: Session & { operationId: string }) {
	const db = connect(database);
	let lookups = 0;
	let unexpected = 0;
	function blocked(): never {
		unexpected++;
		throw Error("Unexpected work during reconciliation");
	}
	try {
		const agent = createAgent(
			{
				db,
				clock: () => new Date(),
				key: () => Buffer.from(hex, "hex"),
				leaseMs: 10000,
				start: blocked,
				discovery: {
					maximum: 1,
					read: blocked,
					decide: blocked,
					async lookupUsage(id) {
						lookups++;
						const [row] =
							await db`select usage from integrated_child_log where operation_id=${id} and phase='discovery'`;
						const receipt = row?.usage as DiscoveryUsage | null;
						if (!receipt) return null;
						return proof === "mismatch"
							? {
									...receipt,
									scope: { ...receipt.scope, grantRevision: "other" },
								}
							: receipt;
					},
				},
			},
			direct,
			{ file: { export: blocked } },
			source,
		);
		const first = await agent.reconcileDiscovery(operationId);
		const replay = await agent.reconcileDiscovery(operationId);
		const dispatch = await agent.dispatch(new AbortController().signal).then(
			(r) => r.status,
			(e) => (e instanceof ExecutionDenied ? "denied" : Promise.reject(e)),
		);
		assert.equal(unexpected, 0);
		return { first, replay, dispatch, lookups };
	} finally {
		await db.close();
	}
}

if (import.meta.main)
	console.log(JSON.stringify(await confirm(await Bun.stdin.json())));

// The database is disposable and exclusive to this arm. Compare complete rows,
// including receipt identities, content and all unrelated billing operations.
async function independentRows(db: SQL, id: string) {
	return Promise.all([
		db`select * from delivery_receipt order by operation_id`,
		db`select * from delivery_result order by id`,
		db`select * from billing_usage where operation_id<>${id} order by operation_id`,
		db`select * from commitment_effect order by operation_id`,
	]);
}

export async function recoverDayUsage(
	day: IntegratedDayReport,
	session: Session,
	socketPath: string,
) {
	const operationId = day.discovery.operation?.operationId;
	assert(operationId);
	const before = connect(session.database, socketPath);
	const original = await independentRows(before, operationId).finally(() =>
		before.close(),
	);
	if (session.proof === "revoked") {
		const db = connect(session.database, socketPath);
		const { personId, workspaceId, goalId, sourceId } = session.source;
		try {
			const changed =
				await db`update identity_source set active=false where person_id=${personId} and workspace_id=${workspaceId} and goal_id=${goalId} and source_id=${sourceId} and active returning source_id`;
			assert.equal(changed.length, 1);
		} finally {
			await db.close();
		}
	}
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			env: { PATH: process.env.PATH, MIRLA_TEST_SOCKET: socketPath },
			stdin: new Blob([JSON.stringify({ ...session, operationId })]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const result = await bounded(child, async () => {
		const [code, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		assert(code === 0 && !err, "Usage recovery child failed");
		return JSON.parse(out) as Awaited<ReturnType<typeof confirm>>;
	});
	const db = connect(session.database, socketPath);
	try {
		const rows =
			await db`select w.state as journal,u.state as charge,u.held::int,u.spent::int,u.invalid,
 (select count(*)::int from integrated_child_log where phase='discovery') as calls,
 (select count(note)::int from worker_discovery) as notes,
 (select count(*)::int from worker_owner_decision) as requests,
 (select count(*)::int from delivery_discovery_receipt) as notices
 from worker_discovery w join billing_usage u on u.operation_id=w.operation where w.operation=${operationId}`;
		assert(
			rows.length === 1 && !rows[0].invalid,
			"Missing or invalid discovery evidence",
		);
		const [row] = rows;
		const [balance] =
			await db`select spent,reserved from billing_balances where kind='person' and owner_id=${session.source.personId} and resource='tokens'`;
		assert(balance);
		return {
			operationId,
			pid: child.pid,
			...result,
			calls: Number(row.calls),
			journalState: String(row.journal),
			charge: String(row.charge),
			held: Number(row.held),
			spent: row.spent as number | null,
			requests: Number(row.requests),
			notes: Number(row.notes),
			notices: Number(row.notices),
			assignedUnchanged: isDeepStrictEqual(
				original,
				await independentRows(db, operationId),
			),
			totalSettled: Number(balance.spent),
			totalHeld: Number(balance.reserved),
		};
	} finally {
		await db.close();
	}
}
