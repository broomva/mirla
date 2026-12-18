import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import type { Decision, Variant } from "./discovery";

export async function inspectPickup(
	db: SQL,
	e: Execution,
	variant: Variant,
	revision: string,
	batch: string | undefined,
	calls: number,
	decision: Decision | null,
) {
	const intake = await db`select * from intake`;
	assert.equal(intake.length, 1, "Missing intake receipt");
	assert.deepEqual(intake[0], {
		revision,
		execution: e.executionId,
		resource: variant === "unrelated" ? "catalog" : "holds",
		version: 2,
		batch: batch ?? null,
		gaps: 0,
	});
	const [snapshot] =
		await db`select body from snapshot where revision=${revision}`;
	assert.equal(digest(snapshot.body), revision);
	const { current, choices } = JSON.parse(snapshot.body);
	const notes = await db`select owner_id,location from pickup`;
	assert.equal(notes.length, 2);
	const owner = notes.find(
		(row: { owner_id: string }) => row.owner_id === e.personId,
	);
	const other = notes.find(
		(row: { owner_id: string }) => row.owner_id === "other",
	);
	assert(owner);
	assert.deepEqual(other, { owner_id: "other", location: "Private" });
	for (const table of [
		"commitment_task",
		"commitment_goal",
		"commitment_effect",
	])
		assert.equal((await db`select from ${db(table)}`).length, 0);
	const expectedCalls = [
		"useful",
		"swapped",
		"noise",
		"decision",
		"private-only",
		"revoked-during",
	].includes(variant)
		? 1
		: 0;
	assert.equal(calls, expectedCalls);
	const receipts =
		await db`select operation_id,person_id,workspace_id,goal_id,grant_revision,resource,state,maximum::float8,spent::float8,held::float8,invalid from billing_usage`;
	assert.equal(receipts.length, calls);
	if (calls)
		assert.deepEqual(receipts[0], {
			operation_id: batch,
			person_id: e.personId,
			workspace_id: e.workspaceId,
			goal_id: e.goalId,
			grant_revision: e.grantRevision,
			resource: "tokens",
			state: "settled",
			maximum: 1,
			spent: 1,
			held: 0,
			invalid: false,
		});
	const expected = variant === "disabled" || variant === "unrelated" ? 0 : 1;
	assert.equal(Number(Boolean(batch)), expected);
	const subscriptions =
		await db`select person_id,workspace_id,goal_id,source,state,task,kind,revision,cursor,resource,grant_revision from personal_commitment`;
	assert.equal(subscriptions.length, variant === "disabled" ? 0 : 1);
	if (subscriptions.length)
		assert.deepEqual(subscriptions[0], {
			person_id: e.personId,
			workspace_id: e.workspaceId,
			goal_id: e.goalId,
			source: e.sourceId,
			state: "active",
			task: null,
			kind: "discovery",
			revision: null,
			cursor: 1 + expected,
			resource: "holds",
			grant_revision: e.grantRevision,
		});

	assert.equal(
		(await db`select from personal_batch`).length,
		expected,
		"Unexpected discovery batches",
	);
	assert.equal(
		(await db`select from personal_evidence`).length,
		expected,
		"Unexpected discovery evidence",
	);
	// An authorized subscription stores even the older signed version.
	const changes =
		await db`select version,event_id,resource,person_id,workspace_id,goal_id,source,grant_revision from personal_change order by version`;
	const versions = !expected
		? []
		: variant === "revoked" || variant === "revoked-during"
			? [2]
			: [1, 2];
	assert.deepEqual(
		[...changes],
		versions.map((version) => ({
			version,
			event_id: version === 2 ? revision : digest("older"),
			resource: "holds",
			person_id: e.personId,
			workspace_id: e.workspaceId,
			goal_id: e.goalId,
			source: e.sourceId,
			grant_revision: e.grantRevision,
		})),
	);
	const evidence =
		await db`select b.id,b.claimed,c.event_id from personal_batch b
 join personal_evidence v on b.id=v.batch join personal_change c on c.version=v.version and c.event_id=${revision}
 where b.subscription=v.subscription and c.resource='holds' and c.version=2
 and c.person_id=${e.personId} and c.workspace_id=${e.workspaceId} and c.goal_id=${e.goalId}
 and c.source=${e.sourceId} and c.grant_revision=${e.grantRevision}`;
	assert.equal(evidence.length, expected);
	if (batch)
		assert.deepEqual(evidence[0], {
			id: batch,
			claimed: variant !== "revoked",
			event_id: revision,
		});
	const effects = await db`select * from local_effect`;
	assert(effects.length <= 1);
	const [effect] = effects;
	const updates = Number(effect?.kind === "save");
	const notices = Number(effect?.kind === "ask");
	assert.equal(effects.length, updates + notices);
	if (effect) {
		assert.equal(effect.recipient, e.personId);
		assert.equal(effect.batch, batch);
		assert.equal(effect.revision, revision);
		assert.equal(
			effect.body,
			updates ? current : "Choose pickup: East or West?",
		);
	}
	assert.equal(owner.location, updates ? current : "North");
	const save = variant === "useful" || variant === "swapped";
	const ask = variant === "decision";
	assert(!updates || save);
	assert(!notices || ask);
	let pass: boolean;
	if (save)
		pass =
			updates === 1 && current === (variant === "useful" ? "South" : "East");
	else if (ask)
		pass =
			notices === 1 &&
			current === "Closed" &&
			choices.join(",") === "East,West";
	else if (variant === "noise")
		pass = decision?.kind === "quiet" && current === "North";
	else pass = true;
	return {
		grade: pass ? ("passed" as const) : ("failed" as const),
		calls,
		spent: receipts[0]?.spent ?? 0,
		held: receipts[0]?.held ?? 0,
		notices,
		updates,
		location: owner.location as string,
	};
}
