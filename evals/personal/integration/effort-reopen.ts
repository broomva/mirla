import assert from "node:assert/strict";
import { Goals } from "../../../packages/commitments/goals";
import { type Operation, verifySpend } from "./effort-proof";
import type { EffortTeam } from "./paired-effort";

// Reconstruct the settled operations from storage, without the old stream log.
// Only default calls are expected in this denied-deep exercise.
export async function reopenEffort({ db, root, task }: EffortTeam) {
	const effects =
		await db`select operation_id as id,capability,evidence from commitment_effect where task=${task} order by operation_id`;
	const versions =
		await db`select a.version,a.resource,a.artifact from commitment_artifact a join commitment_task t using(goal) where t.id=${task} and a.current and not a.conflict and a.base is null`;
	const operations: Operation[] = [];
	const proposals: { resource: string; text: string }[] = [];
	const levels: string[] = [];
	for (const { id, capability, evidence } of effects) {
		const receipt = JSON.parse(evidence);
		if (capability === "compute") {
			const d = receipt.decision;
			if (d.kind === "effort") levels.push(d.level);
			else if (d.kind === "call") {
				assert.equal(d.name, "publish");
				proposals.push(JSON.parse(d.input));
			} else assert.equal(d.kind, "yield");
			operations.push({ id, level: "default", maximum: 1 });
		} else {
			assert.equal(capability, "publish");
			const saved = versions.find(
				(v: { version: string }) => v.version === receipt.artifact,
			);
			assert(saved && ["draft", "total"].includes(saved.resource));
			operations.push({ id, resource: saved.resource, text: saved.artifact });
		}
	}
	// The separate whole-database audit also rejects orphan or foreign charges.
	const ledger = await verifySpend(db, root, task, operations);
	const state = await new Goals(db).inspect(root);
	assert.equal(state.remaining, 6 - ledger.spent);
	const writes = operations.filter((op) => "resource" in op);
	assert.equal(new Set(writes.map((w) => w.resource)).size, writes.length);
	assert.equal(versions.length, 1 + writes.length);
	assert.equal(state.artifacts.length, versions.length);
	for (const w of writes)
		assert(
			proposals.some((p) => p.resource === w.resource && p.text === w.text),
		);
	const draft = versions.find(
		(v: { resource: string }) => v.resource === "draft",
	);
	const total = versions.find(
		(v: { resource: string }) => v.resource === "total",
	);
	assert.equal(!!total, state.status === "complete");
	return { ledger, operations, proposals, levels, draft, total, effects };
}

export async function settledDraft(team: EffortTeam) {
	const { db, task, root } = team;
	const { draft, total, operations, levels, ledger, proposals } =
		await reopenEffort(team);
	const [row] =
		await db`select checkpoint from commitment_task where id=${task} and state='waiting' and reason='budget' and fence is null and revision=1`;
	const cp = row?.checkpoint;
	const write = operations.find(
		(op) => "resource" in op && op.resource === "draft",
	);
	if (
		!draft ||
		total ||
		!write ||
		!cp?.progress ||
		cp.artifacts?.length !== 1 ||
		cp.artifacts[0] !== draft.version ||
		cp.evidence?.length !== 1 ||
		cp.evidence[0] !== write.id
	)
		return null;
	if (typeof cp.progress !== "string") return null;
	let p: Record<string, unknown> | null;
	try {
		p = JSON.parse(cp.progress);
	} catch {
		return null;
	}
	if (p?.version !== 1 || p.profile !== "synthetic") return null;
	if (
		p.task !== task ||
		p.agentId !== root.agentId ||
		p.agentRevision !== root.agentRevision ||
		p.grant !== root.grantRevision ||
		p.revision !== 1 ||
		p.level !== "default" ||
		p.reason !== "budget" ||
		p.pending ||
		p.decision
	)
		return null;
	assert([4, 5].includes(ledger.spent));
	assert.deepEqual(proposals, [{ resource: "draft", text: draft.artifact }]);
	const misses = ledger.spent - 3;
	assert.equal(levels.filter((level) => level === "deep").length, 1);
	assert.equal(
		levels.filter((level) => level !== "deep" && level !== "default").length,
		misses,
	);
	const feedback = [
		...Array(misses).fill("Unsupported effort"),
		"Denied effort: deep",
	];
	if (JSON.stringify(p.recent) !== JSON.stringify(feedback)) return null;
	return {
		version: draft.version as string,
		text: draft.artifact as string,
		feedback,
		spent: ledger.spent,
	};
}
