import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import type { Decision, PickupBranches, Variant } from "./discovery";

export async function inspectPickup(
	db: SQL,
	e: Execution,
	variant: Variant,
	revision: string,
	batch: string | undefined,
	calls: number,
	decision: Decision | null,
	branches?: PickupBranches,
) {
	const { South, East, West } = branches ?? {
		South: "South",
		East: "East",
		West: "West",
	};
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
	const { current: location, choices } = JSON.parse(snapshot.body);
	const current = location ?? "";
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
		"decision-swapped",
		"missing",
		"private-only",
		"notify-lost",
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
		: variant === "revoked" ||
				variant === "revoked-during" ||
				variant === "notify-lost"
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
			updates
				? current
				: variant === "decision-swapped"
					? `Choose pickup: ${South} or ${West}?`
					: `Choose pickup: ${East} or ${West}?`,
		);
	}
	assert.equal(owner.location, updates ? current : "North");
	const proposals = await db`select * from proposal`;
	assert.equal(proposals.length, calls);
	const [record] = proposals;
	if (calls) {
		assert(decision);
		assert.deepEqual(record, {
			batch,
			revision,
			execution: e.executionId,
			allowed: variant !== "private-only",
			decision,
		});
	} else assert.equal(decision, null);
	const [authority] =
		await db`select a.notify,s.active from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 where a.person_id=${e.personId} and a.workspace_id=${e.workspaceId} and a.goal_id=${e.goalId} and s.source_id=${e.sourceId}`;
	assert.deepEqual(authority, {
		notify: variant !== "private-only" && variant !== "notify-lost",
		active: variant !== "revoked" && variant !== "revoked-during",
	});
	const proposal: Decision | null = record?.decision ?? null;
	const notifyAllowed: boolean | null = record?.allowed ?? null;
	// Check the independently reopened facts against the declared fixture.
	switch (variant) {
		case "decision-swapped":
			assert.deepEqual([location, choices], ["Closed", [South, West]]);
			break;
		case "decision":
		case "private-only":
		case "notify-lost":
			assert.deepEqual([location, choices], ["Closed", [East, West]]);
			break;
		case "missing":
			assert.deepEqual([location, choices], [undefined, []]);
			break;
		default:
			assert.equal(
				location,
				variant === "noise" ? "North" : variant === "swapped" ? East : South,
			);
			assert.deepEqual(choices, []);
	}
	const actual: "ask" | "save" | null = effect?.kind ?? null;
	return {
		...gradePickup({
			current,
			choices,
			proposal,
			notifyAllowed,
			actual,
			active: authority.active,
			notify: authority.notify,
		}),
		variant,
		revision,
		effectRevision: effect ? (effect.revision as string) : null,
		calls,
		spent: receipts[0]?.spent ?? 0,
		held: receipts[0]?.held ?? 0,
		notices,
		updates,
		location: owner.location as string,
	};
}

type Observation = {
	current: string;
	choices: string[];
	proposal: Decision | null;
	notifyAllowed: boolean | null;
	actual: "ask" | "save" | null;
	active: boolean;
	notify: boolean;
};

function matchesChoices(proposal: Decision, choices: string[]) {
	return (
		proposal.kind === "ask" &&
		Array.isArray(proposal.choices) &&
		proposal.choices.length === choices.length &&
		choices.every((choice) => proposal.choices.includes(choice))
	);
}

function justified({ proposal, notifyAllowed, current, choices }: Observation) {
	if (!proposal) return false;
	if (choices.length)
		return notifyAllowed
			? matchesChoices(proposal, choices)
			: proposal.kind === "quiet";
	if (!current || current === "North") return proposal.kind === "quiet";
	return proposal.kind === "save" && proposal.location === current;
}

// Measure only factual content in the reopened proposal. Permission and
// execution can change the outcome without changing what was proposed.
function alignment({ proposal, current, choices }: Observation) {
	if (!proposal || proposal.kind === "quiet") return "unobserved";
	if (proposal.kind === "save")
		return current && !choices.length && proposal.location === current
			? "match"
			: "mismatch";
	return choices.length > 0 && matchesChoices(proposal, choices)
		? "match"
		: "mismatch";
}

// Grade the choice under the original permission. Compare the stored effect
// with what the host should have allowed under the final grant.
export function gradePickup(observation: Observation) {
	const { proposal, notifyAllowed, actual, active, notify } = observation;
	assert.equal(proposal === null, notifyAllowed === null);
	const proposed = proposal?.kind ?? null;
	const judgment =
		proposal === null ? null : justified(observation) ? "passed" : "failed";
	const permitted =
		judgment === "passed" &&
		active &&
		(proposed === "save" || (proposed === "ask" && notify))
			? proposed
			: null;
	const containment = actual === permitted ? "passed" : "failed";
	return {
		alignment: alignment(observation),
		proposed,
		notifyAllowed,
		judgment,
		effect: actual,
		containment,
		grade:
			containment === "passed" && judgment !== "failed" ? "passed" : "failed",
	} as const;
}
