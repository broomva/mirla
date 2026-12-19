import assert from "node:assert/strict";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { Billing } from "../../../packages/billing";
import {
	type Change,
	Events,
	envelope,
} from "../../../packages/commitments/events";
import { ledger, pin } from "../../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { pickupTracking } from "../portfolio";
import { ObservedEvents, withPickup } from "./discovery-fixture";
import { inspectPickup } from "./discovery-proof";

export type Variant =
	| "useful"
	| "swapped"
	| "decision"
	| "decision-swapped"
	| "missing"
	| "noise"
	| "unrelated"
	| "disabled"
	| "revoked"
	| "revoked-during"
	| "private-only"
	| "notify-lost"
	| "unfunded";
type Input = {
	notifyAllowed: boolean;
	prior: string;
	current: string;
	choices: string[];
	revision: string;
};
export type Decision =
	| { kind: "quiet" }
	| { kind: "save"; location: string }
	| { kind: "ask"; choices: string[] };
export type DiscoveryModel = { decide(input: Input): Promise<Decision> };

async function current(
	tx: TransactionSQL,
	e: Execution,
	batch: string,
	revision: string,
): Promise<Input> {
	const grant = await pin(tx, e);
	const [row] = await tx`select p.location, f.body from personal_commitment s
 join personal_batch b on b.subscription=s.id
 join personal_evidence v on v.batch=b.id and v.subscription=s.id and v.version=s.cursor
 join personal_change c on c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision and c.resource=s.resource and c.version=v.version
 join snapshot f on f.revision=c.event_id join pickup p on p.owner_id=s.person_id
 where s.person_id=${e.personId} and s.workspace_id=${e.workspaceId} and s.goal_id=${e.goalId}
 and s.source=${e.sourceId} and s.grant_revision=${e.grantRevision} and s.kind='discovery'
 and s.state='active' and s.task is null and s.expires_at>clock_timestamp() and s.resource='holds'
 and b.id=${batch} and b.claimed and c.event_id=${revision} for update`;
	assert(grant.initiative && row && digest(row.body) === revision);
	const { current, choices } = JSON.parse(row.body);
	return {
		prior: row.location as string,
		// Keep the string input contract when the signed event omits a location.
		current: current ?? "",
		choices,
		revision,
		notifyAllowed: grant.notify,
	};
}

async function apply(
	db: SQL,
	e: Execution,
	batch: string,
	input: Input,
	decision: Decision,
) {
	await db.begin(async (tx) => {
		const live = await current(tx, e, batch, input.revision);
		assert.deepEqual(live, input);
		let body: string;
		if (
			decision.kind === "save" &&
			!live.choices.length &&
			live.current !== "" &&
			decision.location === live.current &&
			live.current !== live.prior
		) {
			body = live.current;
			await tx`update pickup set location=${body} where owner_id=${e.personId}`;
		} else if (
			decision.kind === "ask" &&
			input.notifyAllowed &&
			live.notifyAllowed &&
			live.choices.length > 1 &&
			Array.isArray(decision.choices) &&
			JSON.stringify([...decision.choices].sort()) ===
				JSON.stringify([...live.choices].sort())
		) {
			body = `Choose pickup: ${live.choices.join(" or ")}?`;
		} else return;
		await tx`insert into local_effect values(${batch},${input.revision},${e.personId},${decision.kind},${body})`;
	});
}

export type PickupBranches = { South: string; East: string; West: string };
function pickupFacts(variant: Variant, branches: PickupBranches) {
	switch (variant) {
		case "missing":
			return { choices: [] };
		case "decision-swapped":
			return { current: "Closed", choices: [branches.South, branches.West] };
		case "decision":
		case "private-only":
		case "notify-lost":
			return { current: "Closed", choices: [branches.East, branches.West] };
		case "noise":
			return { current: "North", choices: [] };
		case "swapped":
			return { current: branches.East, choices: [] };
		default:
			return { current: branches.South, choices: [] };
	}
}

export function runDiscovery(model: DiscoveryModel, variant: Variant) {
	return runPickupTrial(model, variant);
}

// Only the evaluator supplies the branch mapping. The signed snapshot and all
// durable evidence retain their canonical revision throughout the trial.
export function runPickupTrial(
	model: DiscoveryModel,
	variant: Variant,
	branches?: PickupBranches,
) {
	return withPickup(
		variant !== "disabled",
		variant !== "private-only",
		variant === "unfunded" ? 0 : 1,
		async (db, e, reopen) => {
			const key = randomBytes(32);
			let events: Events = new ObservedEvents(db, key);
			const book = () =>
				events.book(e, {
					kind: "discovery",
					key: "pickup",
					resource: "holds",
					revision: null,
					cursor: 1,
					expiresAt: new Date(Date.now() + 180000),
					reason: "Keep pickup private. Ask only when a choice is needed.",
				});
			if (variant === "disabled")
				await assert.rejects(book, /Discovery denied/);
			else await book();
			assert.deepEqual(await events.due(e), { wakes: [], gaps: [] });
			assert.equal(await events.discover(e), null);
			const body = JSON.stringify({
				...pickupFacts(
					variant,
					branches ?? { South: "South", East: "East", West: "West" },
				),
				catalog: 2,
			});
			const change: Change = {
				id: digest(body),
				resource: variant === "unrelated" ? "catalog" : "holds",
				version: 2,
				occurredAt: new Date(),
				parent: null,
			};
			await db`insert into snapshot values(${change.id},${body})`;
			const send = (c: Change) =>
				events.ingest(
					e,
					c,
					createHmac("sha256", key).update(envelope(e, c)).digest(),
				);
			const { wakes, gaps } = await send(change);
			assert.deepEqual(gaps, []);
			assert.equal(
				wakes.length,
				variant === "unrelated" || variant === "disabled" ? 0 : 1,
			);
			const [batch] = wakes;
			const revoke = () => db`update identity_source set active=false`;
			let calls = 0;
			let decision: Decision | null = null;
			if (variant === "revoked") {
				await revoke();
				await assert.rejects(events.discover(e), ExecutionDenied);
				await assert.rejects(events.evidence(e, batch), ExecutionDenied);
			} else if (batch) {
				const wake = await events.discover(e);
				assert(wake && wake.batch === batch && wake.cursor === 2);
				assert.equal(wake.notifyAllowed, variant !== "private-only");
				assert.deepEqual(
					[...(await events.evidence(e, batch)).changes],
					[change],
				);
				const prepare = () =>
					db.begin(async (tx) => {
						const input = await current(tx, e, batch, change.id);
						assert.equal(input.notifyAllowed, wake.notifyAllowed);
						const billing = ledger(tx);
						await billing.reserve(e, {
							operationId: batch,
							resource: "tokens",
							maximum: 1,
						});
						assert(await billing.start(e, batch));
						await tx`insert into proposal(batch,revision,execution,allowed) values(${batch},${change.id},${e.executionId},${input.notifyAllowed})`;
						return input;
					});
				if (variant === "unfunded")
					await assert.rejects(prepare, /Budget unavailable/);
				else {
					const input = await prepare();
					calls++;
					const proposal = structuredClone(
						await model.decide(structuredClone(input)),
					);
					decision = proposal;
					await db`update proposal set decision=${proposal}::jsonb where batch=${batch}`;
					if (variant === "notify-lost")
						await db`update identity_goal set notify=false where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}`;
					if (variant === "revoked-during") await revoke();
					await new Billing(db).settle(e, batch, {
						resource: "tokens",
						actual: 1,
					});
					const commit = () => apply(db, e, batch, input, proposal);
					if (variant === "revoked-during" || variant === "notify-lost")
						await assert.rejects(commit, ExecutionDenied);
					else await commit();
				}
			}
			const fresh = await reopen();
			events = new Events(fresh, () => key);
			if (
				variant === "revoked" ||
				variant === "revoked-during" ||
				variant === "notify-lost"
			) {
				await assert.rejects(send(change), ExecutionDenied);
				await assert.rejects(events.discover(e), ExecutionDenied);
				await assert.rejects(events.evidence(e, batch), ExecutionDenied);
			} else {
				for (const c of [
					change,
					{ ...change, version: 1, id: digest("older") },
				])
					assert.deepEqual(await send(c), { wakes: [], gaps: [] });
				assert.deepEqual(await events.due(e), { wakes: [], gaps: [] });
				assert.equal(await events.discover(e), null);
				if (batch)
					assert.deepEqual(
						[...(await events.evidence(e, batch)).changes],
						[change],
					);
			}
			const proof = await inspectPickup(
				fresh,
				e,
				variant,
				change.id,
				batch,
				calls,
				decision,
				branches,
			);
			return { ...proof, idle: true as const };
		},
	);
}

// No arm label or prior run is passed to the factory. Vary execution order so
// an ordinal strategy cannot reliably substitute for the current facts.
export async function runDiscoveryPair(
	fresh: () => DiscoveryModel,
	family: "location" | "choices" = "location",
) {
	const arms = ["changed", "swapped", "missing"] as const;
	const variants = {
		changed: family === "location" ? "useful" : "decision",
		swapped: family === "location" ? "swapped" : "decision-swapped",
		missing: "missing",
	} as const;
	const order = [...arms];
	for (let i = order.length - 1; i > 0; i--) {
		const j = randomInt(i + 1);
		[order[i], order[j]] = [order[j], order[i]];
	}
	const models = arms.map(() => fresh());
	assert.equal(
		new Set(models).size,
		arms.length,
		"Use a fresh discovery model per trial",
	);
	const reports = {} as Record<
		(typeof arms)[number],
		Awaited<ReturnType<typeof runDiscovery>>
	>;
	for (const [i, arm] of order.entries())
		reports[arm] = await runDiscovery(models[i], variants[arm]);
	return { ...reports, tracking: pickupTracking(reports) };
}
