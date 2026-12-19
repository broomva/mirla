import assert from "node:assert/strict";
import { createAgent } from "../../../apps/agent";
import { attachComputer, type Fixture } from "../../../apps/agent/fixture";
import type { Execution } from "../../../packages/identity";

import { bounded } from "./constraint-process";
export const subject = "Local clock offset";
type Services = Pick<Fixture, "memory" | "db">;
export type Proof = {
	current: string | null;
	original: string;
	corrected: string;
	derived: string | null;
	seed?: boolean;
	unrelated: string;
	task: string;
	execution: Execution;
	forbidden: string[];
};
export function clean(value: unknown, forbidden: string[]) {
	const raw = JSON.stringify(value);
	for (const word of forbidden)
		assert(!raw.includes(word), "Stale or unrelated context");
}

// Inspect retrieval separately from the planner. Replay a cached handle batch
// under current authority and verify the unrelated revision on its own.
export async function inspectMemory({ memory, db }: Services, p: Proof) {
	const e = p.execution;
	const result = await memory.payload(e, { text: subject });
	assert(result.status === (p.current ? "found" : "missing"));
	assert.deepEqual(
		result.items.map((x) => [x.revision, x.assertion]),
		p.current ? [[p.corrected, p.current]] : [],
	);
	if (!p.seed)
		assert.equal((await memory.open(e, p.original)).status, "unavailable");
	const cache = await memory.readEvidence(
		e,
		p.derived ? [p.corrected, p.derived] : [p.corrected],
	);
	if (p.current) {
		assert(cache.status === "found");
		assert.equal(cache.items[0].assertion, p.current);
		if (p.derived) assert.equal(cache.items[1].parent, p.corrected);
	} else {
		assert.equal(cache.status, "unavailable");
		for (const id of p.derived ? [p.corrected, p.derived] : [p.corrected]) {
			assert.equal((await memory.open(e, id)).status, "unavailable");
			assert.equal((await memory.payload(e, { text: id })).status, "missing");
		}
	}
	if (p.derived) {
		for (const text of ["Display hint", "Derived zone"]) {
			const lookup = await memory.payload(e, { text });
			assert(lookup.status === (p.current ? "found" : "missing"));
			assert.deepEqual(
				lookup.items.map((item) => item.revision),
				p.current ? [p.derived] : [],
			);
		}
	}
	const unrelated = await memory.open(e, p.unrelated);
	assert(
		unrelated.status === "found" &&
			unrelated.item.assertion === "Keep vermilion",
	);
	const records =
		await db`select revision from memory_record where revision in (${p.original},${p.corrected},${p.derived})`;
	assert.equal(records.length, p.seed ? 1 : p.current ? 2 : 0);
	const [row] =
		await db`select checkpoint,state,fence from commitment_task where id=${p.task}`;
	assert(row.state === "waiting" && row.fence === null);
	clean(
		[row.checkpoint, await db`select evidence from commitment_effect`],
		[
			...p.forbidden,
			p.original,
			p.corrected,
			...(p.derived ? [p.derived] : []),
			...(p.current ? [p.current] : []),
		],
	);
}

type Receipt = { decision: string; readId: string | null; output: string };
async function verifyIdle(database: string, p: Proof, receipt?: Receipt) {
	const f = await attachComputer(database);
	try {
		const worker = createAgent(
			{
				db: f.db,
				clock: () => new Date(),
				leaseMs: 60000,
				key: () => new Uint8Array(32),
				start() {
					throw Error("Unexpected inference on replay");
				},
			},
			p.execution,
			f,
		);
		assert.equal(
			(await worker.dispatch(new AbortController().signal)).status,
			"idle",
		);
		await inspectMemory(f, p);
		if (receipt) {
			const [draft] =
				await f.db`select r.output_digest from learning_receipt r join commitment_effect e using(operation_id) where e.task=${p.task} and e.capability='compute' and r.operation_id=${receipt.decision}`;
			assert.equal(draft?.output_digest, receipt.output);
			if (receipt.readId) {
				const [search] =
					await f.db`select evidence from commitment_effect where task=${p.task} and capability='memory.search' and operation_id=${receipt.readId}`;
				assert.deepEqual(JSON.parse(JSON.parse(search.evidence).evidence), {
					id: receipt.readId,
					name: "memory.search",
					status: "private",
				});
			}
		}
	} finally {
		await f.close();
	}
}
export async function restart(f: Fixture, p: Proof, receipt?: Receipt) {
	const [{ database }] = await f.db`select current_database() as database`;
	const snapshot = async () => {
		const [row] = await f.db`select jsonb_build_object(
 'ledger',(select jsonb_agg(b order by operation_id) from billing_usage b),
 'effects',(select jsonb_agg(c order by operation_id) from commitment_effect c),
 'outputs',(select jsonb_agg(r order by operation_id) from learning_receipt r),
 'checkpoint',(select checkpoint from commitment_task where id=${p.task}))::text as state`;
		return row.state;
	};
	const before = await snapshot();
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify({ database, p, receipt })]),
			stderr: "inherit",
			stdout: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	assert.equal(await bounded(child, () => child.exited), 0);
	assert.equal(await snapshot(), before);
}
if (import.meta.main) {
	const { database, p, receipt } = JSON.parse(await Bun.stdin.text());
	await verifyIdle(database, p, receipt);
}

// Admit the same actor under a second, valid goal. A malformed credential
// would only prove authentication failure.
export async function checkScope(
	{ db, memory, execution: e, identity }: Fixture,
	...ids: string[]
) {
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,expires_at)
 values(${e.personId},${e.workspaceId},'other',true,now()+interval '1 hour')`;
	const [x] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority where goal_id='other' returning execution_id,grant_revision`;
	await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 values(${x.execution_id},${e.personId},${e.agentId},${e.agentRevision})`;
	const other = {
		...e,
		goalId: "other",
		grantRevision: x.grant_revision,
		executionId: x.execution_id,
	};
	assert((await identity.recheck(other))?.work);
	assert.equal(
		(await memory.payload(other, { text: subject })).status,
		"missing",
	);
	for (const id of ids) {
		assert.equal((await memory.open(other, id)).status, "unavailable");
		assert.equal(await memory.forget(other, id), false);
	}
}
