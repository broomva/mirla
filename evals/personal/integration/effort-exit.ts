import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import { bounded } from "./constraint-process";
import type { ContinuationInput } from "./effort-continuation-model";
import type { Phase, Setup } from "./effort-exit-child";
import { gradeTotal } from "./effort-proof";
import { reopenEffort, settledDraft } from "./effort-reopen";
import { type EffortTeam, setupEffort } from "./paired-effort";

async function dispatch(
	setup: Setup,
	phase: Phase,
): Promise<{
	pid: number;
	code: number;
	status: string;
	view?: ContinuationInput;
}> {
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			`${import.meta.dir}/effort-exit-child.ts`,
		],
		{
			stdin: new Blob([JSON.stringify({ ...setup, phase })]),
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	return bounded(child, async () => {
		const [code, output] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		if (code === 81 || code === 83) {
			assert.equal(phase, code === 81 ? "first" : "resume");
			assert.equal(output, "");
			return {
				pid: child.pid,
				code,
				status: code === 81 ? "budget" : "pending",
			};
		}
		assert.equal(code, 0);
		if (setup.continuation && phase === "resume") {
			const { status, view } = JSON.parse(output);
			assert(["complete", "budget", "waiting"].includes(status));
			return { pid: child.pid, code, status, view };
		}
		const status = output.trim();
		if (phase === "idle") assert.equal(status, "");
		else assert(["complete", "budget", "waiting"].includes(status));
		return { pid: child.pid, code, status };
	});
}

type Gap = "artifact" | "receipt" | "denial" | "malformed" | undefined;

export async function exerciseEffort(
	team: EffortTeam,
	values: number[],
	path: string,
	name: string,
	missing: Gap,
	batch?: Setup["batch"],
) {
	const { db, root, task } = team;
	await setupEffort(team, values);
	const [{ database }] = await db`select current_database() as database`;
	// Freeze the replacement's entire input before any worker runs.
	const setup = { database, root, task, path, name, continuation: !!batch };
	const first = await dispatch({ ...setup, batch }, "first");
	if (batch) assert.equal(first.code, 81);
	if (missing)
		assert.equal(first.code, 81, "Gap requires a settled effort denial");
	const before = await reopenEffort(team);
	const proof = first.code === 81 ? await settledDraft(team) : null;
	if (batch) {
		assert(proof && gradeTotal(batch.entries, proof.text) === "passed");
		assert.equal(proof.spent, batch.tight ? 5 : 4);
	}
	let boundary: ContinuationInput | null = null;
	const statuses = [first.status];
	let replacement: number | null = null;
	let recovered = false;
	if (first.code === 81) {
		assert(proof);
		if (missing === "malformed")
			await db`update commitment_task set checkpoint=jsonb_set(checkpoint,'{progress}',to_jsonb('{'::text)) where id=${task}`;
		else if (missing === "receipt")
			await db`update commitment_task set checkpoint=jsonb_set(checkpoint,'{evidence}','[]') where id=${task}`;
		else if (missing === "denial")
			await db`update commitment_task set checkpoint=jsonb_set(checkpoint,'{progress}',to_jsonb(replace(checkpoint->>'progress','Denied effort: deep',''))) where id=${task}`;
		else if (missing === "artifact")
			await db`update commitment_task set checkpoint=jsonb_set(checkpoint,'{artifacts}','[]') where id=${task}`;
		const next = await dispatch(setup, "resume");
		replacement = next.pid;
		assert.notEqual(replacement, first.pid);
		statuses.push(next.status);
		assert.equal(next.code, missing ? 83 : 0);
		recovered = next.code === 0;
		if (batch && recovered) {
			assert(next.view);
			assert.deepEqual(next.view, { values, draft: proof.text });
			boundary = next.view;
		}
		const [events] =
			await db`select count(*)::int as n from commitment_event where task=${task} and event_id='resume'`;
		assert.equal(events.n, Number(recovered));
	}
	const after = await reopenEffort(team);
	if (proof) {
		assert.deepEqual(after.draft, before.draft);
		assert.deepEqual(
			after.effects.filter((e: { id: string }) =>
				before.operations.some((op) => op.id === e.id),
			),
			[...before.effects],
		);
		assert.equal(after.ledger.calls, before.ledger.calls + Number(recovered));
	}
	assert.equal(!!after.total, statuses.at(-1) === "complete");
	const snapshot = async () =>
		(
			await db`select jsonb_build_object(
 'usage',(select jsonb_agg(b order by operation_id) from billing_usage b),
 'effects',(select jsonb_agg(e order by operation_id) from commitment_effect e),
 'events',(select jsonb_agg(v order by task,revision,event_id) from commitment_event v),
 'tasks',(select jsonb_agg(t order by id) from commitment_task t),
 'artifacts',(select jsonb_agg(a order by version) from commitment_artifact a))::text as state`
		)[0].state;
	const prior = await snapshot();
	if (recovered) assert(!(await new Goals(db).wake(root, task, 1, "resume")));
	const idle = await dispatch(setup, "idle");
	assert(![first.pid, replacement].includes(idle.pid));
	assert.equal(await snapshot(), prior);
	const result = await reopenEffort(team);
	const artifact: string | null = result.total?.artifact ?? null;
	return {
		...result.ledger,
		artifact,
		grade: gradeTotal(batch ? [...batch.entries, ...values] : values, artifact),
		...(batch ? { boundary } : {}),
		statuses,
		early:
			!!result.total && result.ledger.calls === 1 && result.ledger.spent === 2,
		draft: result.draft?.artifact ?? null,
		operationIds: result.operations.map((o) => o.id),
		prefix: proof,
		proposedTotal:
			result.proposals.find((p) => p.resource === "total")?.text ?? null,
		first,
		replacement,
		recovered,
		idle: true,
	};
}

export async function runEffortExit(
	path: string,
	name = "adaptive",
	missing?: Gap,
) {
	assert(isAbsolute(path));
	async function run(values: number[], gap?: Gap) {
		let report!: Awaited<ReturnType<typeof exerciseEffort>>;
		await syntheticTeam(
			scripted(() => wait),
			async (team) => {
				report = await exerciseEffort(team, values, path, name, gap);
			},
		);
		return report;
	}
	return {
		easy: await run([11, -3]),
		difficult: await run(
			[11, -3, 17, -8, 25, -19, 6, -12, 14, -9, 3, -7],
			missing,
		),
	};
}
