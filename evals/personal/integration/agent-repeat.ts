import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type { OwnerContext } from "../../../apps/worker/owner-repeat";
import { Events, envelope } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { pickupDecision, preparePickup } from "./agent-owner";
import { withPickup } from "./discovery-fixture";

type Trial =
	| "same"
	| "item"
	| "deadline"
	| "options"
	| "removed"
	| "delayed"
	| "gap-removed"
	| "missing"
	| "off"
	| "concurrent"
	| "chain"
	| "window"
	| "scope"
	| "grant"
	| "revoked"
	| "invalid"
	| "gap-item"
	| "gap-options";
type Input = {
	hold: string;
	deadline: string;
	choices: string[];
	version: number;
};
type Proposal = { note: string | null; ask?: string[] };

function facts(trial: Trial, version: number) {
	const removed =
		version === 3 && (trial === "removed" || trial === "gap-removed");
	return {
		version,
		hold:
			version === 3 && (trial === "item" || trial === "gap-item") ? "B" : "A",
		deadline: version === 3 && trial === "deadline" ? "10:00" : "12:00",
		current: removed ? null : "Closed",
		choices: removed
			? []
			: version === 3 && (trial === "options" || trial === "gap-options")
				? ["South", "West"]
				: ["East", "West"],
	};
}

export async function runOwnerRepeat(
	decide: (input: Input) => Promise<Proposal>,
	trial: Trial,
	answer: "East" | "West" | null | undefined,
) {
	const delayed = trial === "delayed" || trial.startsWith("gap-");
	const limit =
		trial === "window" ? 10 : ["removed", "chain"].includes(trial) ? 3 : 2;
	return withPickup(true, true, limit, async (db, source, reopen) => {
		const key = randomBytes(32);
		const direct = await preparePickup(db, source, key, limit);
		const versions: number[] = [],
			statuses: string[] = [],
			proposals: Proposal[] = [];
		const compared: string[] = [];
		const context: OwnerContext = async (tx, { revision }) => {
			compared.push(revision);
			const [row] =
				await tx`select body from snapshot where revision=${revision} for share`;
			if (!row) return null;
			const { hold, deadline, version } = JSON.parse(row.body);
			if (trial === "invalid" && version === 3) return null;
			return { body: row.body, key: JSON.stringify([hold, deadline]) };
		};
		function service(client: SQL) {
			return createAgent(
				{
					db: client,
					clock: () => new Date(),
					key: () => key,
					leaseMs: 5000,
					start() {
						throw Error("Unexpected task");
					},
					discovery: {
						maximum: 1,
						ownerSession: "local",
						ownerDecision: pickupDecision(source.personId),
						ownerContext: trial === "off" ? undefined : context,
						async read(id) {
							return (
								(
									await client`select body from snapshot where revision=${id}`
								)[0]?.body ?? null
							);
						},
						async decide(input) {
							const { version, hold, deadline, choices } = JSON.parse(
								input.body,
							);
							versions.push(version);
							const proposal = structuredClone(
								await decide({ version, hold, deadline, choices }),
							);
							proposals.push(proposal);
							if (trial === "revoked" && version === 3)
								await client`update identity_source set active=false`;
							return { ...proposal, actual: 1 };
						},
					},
				},
				direct,
				{
					file: {
						async export() {
							throw Error("Unexpected export");
						},
					},
				},
				source,
			);
		}
		const wake = async (client: SQL) =>
			(await service(client).dispatch(new AbortController().signal)).status;
		async function ingest(client: SQL, version: number) {
			const data = facts(trial, version);
			const body = JSON.stringify(data),
				id = digest(body);
			await client`insert into snapshot values(${id},${body})`;
			await client`insert into catalog values(${id},${JSON.stringify(data.choices)}::text::jsonb)`;
			const change = {
				id,
				resource: "holds",
				version,
				occurredAt: new Date(),
				parent: null,
			};
			const signature = createHmac("sha256", key)
				.update(envelope(source, change))
				.digest();
			const result = await service(client).receive(change, signature);
			return { change, signature, ...result };
		}
		const first = await ingest(db, 2);
		statuses.push(await wake(db));
		const target = {
			batch: first.wakes[0],
			revision: first.change.id,
			choice: answer ?? null,
		};
		if (answer !== undefined)
			assert.equal(await service(db).resolveOwnerDecision(target), true);
		const fresh = await reopen();
		assert.equal(await wake(fresh), "idle");
		if (trial === "missing")
			await fresh`delete from snapshot where revision=${target.revision}`;
		if (trial === "scope" || trial === "grant") {
			const events = new Events(fresh, () => key);
			if (trial === "scope") {
				const [sub] = await fresh`select id from personal_commitment`;
				await events.edit(source, sub.id, "cancel");
			} else {
				await fresh`update identity_source set active=true`;
				[source] = await fresh<
					Execution[]
				>`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),'local'
 from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			}
			await events.book(source, {
				kind: "discovery",
				key: "again",
				resource: "holds",
				revision: null,
				cursor: 2,
				expiresAt: new Date(Date.now() + 180000),
				reason: "Maintain my library hold.",
			});
		}
		const late = delayed ? await ingest(fresh, 4) : null;
		if (late) {
			assert.equal(late.gaps[0].missing, 3);
			assert.equal(await wake(fresh), "idle");
		}
		let latest = target;
		const counts: number[] = [];
		for (let i = 3; i <= limit + 1; i++) {
			const next = await ingest(fresh, i);
			latest = {
				batch: next.wakes[0],
				revision: (late ?? next).change.id,
				choice: target.choice,
			};
			const prior = compared.length;
			const outcomes = await Promise.all(
				Array.from({ length: trial === "concurrent" || delayed ? 4 : 1 }, () =>
					wake(fresh),
				),
			);
			const completed = outcomes.filter((s) => s !== "pending" && s !== "idle");
			assert.equal(completed.length, 1);
			statuses.push(completed[0]);
			counts.push(compared.length - prior);
		}
		const final = await reopen();
		const host = service(final);
		const historical = await host.confirmOwnerDecision(target),
			last = await host.confirmOwnerDecision(latest);
		if (trial !== "revoked") {
			const replay = late ?? first;
			if (trial !== "grant")
				assert.deepEqual(
					(await host.receive(replay.change, replay.signature)).wakes,
					[],
				);
			assert.equal(await wake(final), "idle");
		}
		const requests =
			await final`select w.version from worker_owner_decision q join worker_discovery w using(batch) where w.revision=q.revision order by w.version`;
		const resolutions = await final`select choice from worker_owner_resolution`;
		const [cost] =
			await final`select sum(spent)::int as spent,sum(held)::int as held,count(*)::int as operations from billing_usage`;
		assert.equal(cost.operations, versions.length);
		const balances =
			await final`select spent,reserved from billing_balances where resource='tokens'`;
		assert.equal(balances.length, 2);
		for (const b of balances)
			assert.deepEqual([b.spent, b.reserved], [cost.spent, cost.held]);
		const effects = await final`select * from local_effect`;
		return {
			versions,
			statuses,
			proposals,
			counts,
			requests: requests.map((r: { version: number }) => r.version),
			resolutions: resolutions.map((r: { choice: string | null }) => r.choice),
			historical,
			latest: last,
			spent: cost.spent,
			held: cost.held,
			deliveries: effects.length,
			idle: trial !== "revoked",
		};
	});
}
