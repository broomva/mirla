import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import type { Computer } from "../../../apps/agent/computer";
import type { Fixture } from "../../../apps/agent/fixture";
import type {
	Decision,
	Dispatch,
	EveModel,
	Runtime,
} from "../../../packages/runtime";
import type { Pin } from "./meeting";

type Scope = Pick<
	Fixture,
	"db" | "task" | "execution" | "projectId" | "identity" | "workspace"
>;
export type Original = Pick<Scope, "task" | "execution" | "projectId"> & {
	database: string;
	scenario: "initial" | "changed";
	computer: Computer;
	pins: Pin[];
};
export type Recovery = {
	worker: string;
	profile: string;
	maximum: number;
	budget: number;
	afterExit?: (scope: Scope) => Promise<void>;
};
const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");

// Bind the original journals and charges, excluding only lease ownership.
async function journal({ db, task, execution: e }: Scope) {
	const [row] =
		await db`select t.checkpoint::text as checkpoint,t.assignment::text as assignment,t.revision,
(select jsonb_agg(jsonb_build_array(f.operation_id,f.capability,f.evidence,b.state,b.spent,b.held,b.maximum,b.invalid) order by f.operation_id)::text
from commitment_effect f join billing_usage b using(operation_id)
where f.task=t.id and f.revision=t.revision and b.resource='tokens' and b.person_id=${e.personId} and b.workspace_id=${e.workspaceId} and b.goal_id=${e.goalId} and b.grant_revision=${e.grantRevision}) as effects
from commitment_task t join commitment_goal g on g.id=t.goal where t.id=${task} and t.execution=${e.executionId} and t.revision=g.revision and g.status='active' and g.deadline>clock_timestamp()`;
	assert(row);
	return row;
}

export async function capture(
	f: Scope,
	model: EveModel,
	d: Dispatch,
	operations: string[],
	output: { id: string; text: string },
	result: { actual: number; decision: Decision },
) {
	const { db, task } = f;
	const artifact = JSON.stringify(output);
	const receipt = JSON.stringify({
		task,
		profile: model.profile,
		operation: d.id,
		maximum: d.maximum,
		operations,
		digest: digest(artifact),
		result,
		journal: await journal(f),
	});
	const [saved] =
		await db`update synthetic_meeting set receipt=${receipt} where task=${task} and receipt is null and artifact=${artifact} returning task`;
	assert(saved);
	// The supervisor retains only a commitment, independently of the two records.
	assert.equal(writeSync(1, digest(receipt)), 64);
	process.exit(86);
}

export async function interrupt(
	f: Scope,
	scenario: Original["scenario"],
	computer: Computer,
	pins: Pin[],
	options: Recovery,
	formatIssue: (text: string) => Promise<string | null>,
) {
	const { db, task, execution, projectId } = f;
	const [{ database }] = await db`select current_database() as database`;
	await db`create table synthetic_meeting(task text primary key,receipt text,artifact text)`;
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			options.worker,
			String(options.maximum),
		],
		{
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
			stdin: Buffer.from(
				JSON.stringify({
					database,
					task,
					execution,
					projectId,
					pins,
					scenario,
					computer,
				} satisfies Original),
			),
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const [exit, anchor] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
	]);
	assert.equal(exit, 86);

	await options.afterExit?.(f);
	await db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.01) from commitment_task where id=${task} and fence is not null`;
	const [expired] =
		await db`select id from commitment_task where id=${task} and fence is not null and lease_end<=clock_timestamp()`;
	assert(expired);
	async function verify() {
		const [row] =
			await db`select receipt,artifact from synthetic_meeting where task=${task}`;
		assert(row?.receipt && row.artifact && digest(row.receipt) === anchor);
		const receipt = JSON.parse(row.receipt);
		assert.equal(receipt.task, task);
		assert.equal(receipt.profile, options.profile);
		assert.equal(receipt.maximum, options.maximum);
		assert.equal(receipt.digest, digest(row.artifact));
		const { operations, operation, result } = receipt;
		const output = JSON.parse(row.artifact);
		assert.equal(operations.length, 2);
		assert.equal(output.id, operations[1]);
		assert.equal(await formatIssue(output.text), null);
		assert(
			result.decision.kind === "yield" &&
				typeof result.decision.question === "string" &&
				result.decision.question.trim(),
		);
		assert(
			Number.isSafeInteger(result.actual) &&
				result.actual >= 0 &&
				result.actual <= options.maximum,
		);
		const current = await journal(f);
		assert.deepEqual({ ...current }, receipt.journal);
		assert.deepEqual(
			JSON.parse(current.assignment).inputs.pins,
			JSON.stringify(pins),
		);
		const checkpoint = JSON.parse(current.checkpoint);
		const state = JSON.parse(checkpoint.progress);
		assert.equal(state.task, task);
		assert.equal(state.profile, options.profile);
		assert.equal(state.grant, execution.grantRevision);
		assert.deepEqual(
			checkpoint.evidence.map((item: string) => JSON.parse(item)),
			operations.map((id: string) => ({
				name: "computer.run",
				id,
				status: "private",
			})),
		);
		assert.equal(state.pending.id, operation);
		assert.equal(state.reason, "dispatch");
		assert.equal(state.pending.proposal.kind, "model");
		const effects = JSON.parse(current.effects);
		assert.equal(effects.length, 5);
		for (const [
			id,
			name,
			evidence,
			status,
			spent,
			held,
			maximum,
			invalid,
		] of effects) {
			assert(!invalid);
			if (id === operation) {
				assert.deepEqual(
					[name, evidence, status, held, maximum],
					["compute", null, "started", options.maximum, options.maximum],
				);
			} else {
				assert.equal(status, "settled");
				assert.equal(held, 0);
				if (operations.includes(id)) {
					assert.equal(name, "computer.run");
					assert.equal(spent, 1);
					assert.deepEqual(JSON.parse(JSON.parse(evidence).evidence), {
						id,
						name,
						status: "private",
					});
				} else assert.equal(name, "compute");
			}
		}
		assert(new Set([...operations, operation]).size === 3);
		for (const id of [...operations, operation])
			assert(effects.some(([key]: string[]) => key === id));
		for (const p of pins) {
			const file = await f.workspace.export(execution, p.revisionId);
			assert.equal(file.digest, p.sha256);
			assert.equal(
				createHash("sha256").update(file.content).digest("hex"),
				p.sha256,
			);
			assert(
				(await f.workspace.history(execution, projectId, file.path)).some(
					(r) => r.current && r.revisionId === p.revisionId,
				),
			);
		}
		const [ok] =
			await db`select 1 where (select count(*) from billing_balances where resource='tokens' and available>=0 and ((kind='person' and owner_id=${execution.personId}) or (kind='workspace' and owner_id=${execution.workspaceId})))=2 and exists(select from agent_balance where agent_id=${execution.agentId} and resource='tokens' and available>=0) and not exists(select from workspace_revision where project_id=${projectId} and path in ('comparison.xlsx','report.md'))`;
		assert(ok);
		assert.equal((await f.identity.recheck(execution))?.state, "active");
		return {
			operations: operations as string[],
			output: output as { id: string; text: string },
			operation,
			result,
		};
	}
	let proof: Awaited<ReturnType<typeof verify>> | null = null;
	let lookups = 0;
	const lookup: Runtime["lookup"] = async (id) => {
		assert.equal(++lookups, 1);
		const found = await verify().catch(() => null);
		if (!found || found.operation !== id) return null;
		proof = found;
		return {
			actual: found.result.actual,
			result: { decision: found.result.decision },
		};
	};
	return { lookup, matched: () => proof, lookups: () => lookups };
}
