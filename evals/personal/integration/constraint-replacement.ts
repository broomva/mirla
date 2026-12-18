import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticHost, wait } from "../../../apps/worker/handoff";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import { bounded } from "./constraint-process";

type Recovery = {
	status: string;
	lookups: string[];
	fence: string | null;
	idle: boolean;
	pid: number;
};

export async function reconcile(
	db: SQL,
	root: Execution,
	lost?: Lease,
): Promise<Recovery> {
	const host = syntheticHost(
		db,
		scripted(() => {
			throw Error("Unexpected replacement inference");
		}),
	);
	const lookups: string[] = [];
	const signal = new AbortController().signal;
	const previous =
		lost ??
		(
			await db`select t.id as task,t.revision,t.fence from commitment_task t join commitment_goal g on g.id=t.goal
 where g.goal_id=${root.goalId} and g.person_id=${root.personId} and g.workspace_id=${root.workspaceId} and t.parent is null`
		)[0];
	let fence: string | null = null;
	const local: Host = {
		...host,
		start(turn) {
			const { lease, assignment, checkpoint } = turn.claim;
			fence = lease.fence;
			const version = assignment.inputs.report;
			assert(
				checkpoint?.questions.includes(`share/${lease.revision}/${version}`),
			);
			return {
				...host.start(turn),
				async lookup(id) {
					assert(
						previous.fence &&
							previous.task === lease.task &&
							previous.revision === lease.revision,
					);
					assert.notEqual(lease.fence, previous.fence);
					await assert.rejects(
						new Goals(db).publish(root, previous, "report", version, "stale"),
						/Stale lease/,
					);
					const [p] = await db`select p.actual,p.decision from provider_proof p
 join commitment_effect f on f.operation_id=p.operation
 join commitment_artifact a on a.version=p.version and a.current and not a.conflict
 join commitment_task t on t.id=f.task and t.goal=a.goal
 where p.operation=${id} and f.task=${lease.task} and f.revision=${lease.revision}
 and f.capability='compute' and p.actual=1 and p.decision=${JSON.stringify(wait)}::text::jsonb
 and exists(select from commitment_effect pub where pub.task=t.id
 and pub.revision=f.revision and pub.capability='publish'
 and pub.evidence::jsonb->>'artifact'=p.version::text)
 and a.base=${version} and a.resource='report'`;
					lookups.push(id);
					return p
						? { actual: p.actual, result: { decision: p.decision } }
						: null;
				},
			};
		},
	};
	const { status } = await createWorker(local, root).dispatch(signal);
	const idle =
		(await createWorker(local, root).dispatch(signal)).status === "idle";
	return { status, lookups, fence, idle, pid: process.pid };
}

// The child has no authority to declare success with an ambiguous replay.
export function replacementFrame(output: string, pid: number) {
	const result: Recovery = JSON.parse(output);
	assert.equal(result.pid, pid);
	assert.equal(result.idle, true);
	const { status, fence, lookups } = result;
	assert(Array.isArray(lookups));
	if (status === "idle") {
		assert.equal(fence, null);
		assert.equal(lookups.length, 0);
	} else {
		assert(status === "waiting" || status === "uncertain");
		assert(
			typeof fence === "string" &&
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
					fence,
				),
		);
		assert(
			lookups.length === 1 &&
				typeof lookups[0] === "string" &&
				lookups[0].length > 0,
		);
	}
	return result;
}

export async function replacement(db: SQL, root: Execution) {
	const [{ database }] = await db`select current_database() as database`;
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify({ database, root })]),
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	return bounded(child, async () => {
		const [status, output] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		assert.equal(status, 0);
		assert.notEqual(child.pid, process.pid);
		return replacementFrame(output, child.pid);
	});
}

if (import.meta.main) {
	const { database, root } = JSON.parse(await Bun.stdin.text());
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path?.startsWith("/tmp/mirla.") && /^team_[a-f0-9]{32}$/.test(database),
	);
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	try {
		console.log(JSON.stringify(await reconcile(db, root)));
	} finally {
		await db.close();
	}
}
