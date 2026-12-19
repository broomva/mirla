import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type { DiscoveryUsage } from "../../../apps/worker/discovery-usage";
import type { OwnerDecision } from "../../../apps/worker/owner-decision";
import { Billing } from "../../../packages/billing";
import { Events, envelope } from "../../../packages/commitments/events";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { withPickup } from "./discovery-fixture";

type Trial =
	| "ambiguous"
	| "swapped"
	| "private"
	| "useful"
	| "noise"
	| "removed"
	| "unchanged"
	| "notify-lost"
	| "revoked"
	| "stale"
	| "unfunded"
	| "concurrent"
	| "off"
	| "expired"
	| "usage"
	| "write-failed"
	| "missing";
type Facts = { current: string | null; choices: string[] };
type Proposal = { note: string | null; ask?: string[] };
type Decide = (
	input: Facts & { previous: string; notifyAllowed: boolean; revision: string },
) => Promise<Proposal>;

function facts(trial: Trial): Facts {
	switch (trial) {
		case "removed":
			return { current: null, choices: [] };
		case "unchanged":
			return { current: "North", choices: [] };
		case "useful":
			return { current: "East", choices: [] };
		case "swapped":
			return { current: "Closed", choices: ["South", "West"] };
		default:
			return { current: "Closed", choices: ["East", "West"] };
	}
}

// Reopen and lock the current catalog and existing pickup independently of
// the proposal. No contact is needed for an unchanged or removed pickup.
export function pickupDecision(owner: string): OwnerDecision {
	return async (tx, input) => {
		const [live] =
			await tx`select body,location,available from snapshot join catalog using(revision)
 cross join pickup where revision=${input.revision} and owner_id=${owner} for share`;
		if (
			!live ||
			digest(live.body) !== input.revision ||
			live.body !== input.body
		)
			return null;
		const { current, choices }: Facts = JSON.parse(live.body);
		if (
			input.resource !== "holds" ||
			!live.location ||
			current !== "Closed" ||
			current === live.location ||
			choices.length < 2 ||
			JSON.stringify(choices) !== JSON.stringify(live.available) ||
			choices.includes(live.location)
		)
			return null;
		return {
			question: `The ${live.location} branch closed. Where should the hold move?`,
			choices,
		};
	};
}

export async function preparePickup(
	db: SQL,
	source: Execution,
	key: Uint8Array,
	limit = 2,
) {
	const dir = `${import.meta.dir}/../../../apps/worker/migrations`;
	for (const f of [
		"022_discovery",
		"023_owner_decision",
		"024_owner_resolution",
	])
		await db.file(`${dir}/${f}.sql`);
	await new Billing(db).setLimit("workspace", "space", "tokens", limit);
	await db`create table catalog(revision text primary key, available jsonb not null)`;
	const [direct]: Execution[] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id) select person_id,workspace_id,goal_id,revision,'local' from identity_authority returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	await new Events(db, () => key).book(source, {
		kind: "discovery",
		key: "pickup",
		resource: "holds",
		revision: null,
		cursor: 1,
		expiresAt: new Date(Date.now() + 180_000),
		reason: "Maintain my library hold.",
	});
	return direct;
}

export async function runOwnerDiscovery(
	decide: Decide,
	trial: Trial = "ambiguous",
	afterRequest?: (
		db: SQL,
		batch: string,
		revision: string,
		connect: (session?: string) => ReturnType<typeof createAgent>,
		direct: Execution,
		source: Execution,
	) => Promise<void>,
) {
	return withPickup(
		true,
		trial !== "private",
		trial === "unfunded" ? 0 : 1,
		async (db, source, reopen) => {
			for (const file of ["022_discovery", "023_owner_decision"])
				await db.file(
					`${import.meta.dir}/../../../apps/worker/migrations/${file}.sql`,
				);
			if (trial === "write-failed") {
				await db`create function interrupt() returns trigger language plpgsql as $$ begin raise exception 'Private storage unavailable'; end $$`;
				await db`create trigger interrupt after insert on worker_owner_decision for each row execute function interrupt()`;
			}
			const [direct] = await db<
				Execution[]
			>`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'local' from identity_authority
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			const key = randomBytes(32);
			const events = new Events(db, () => key);
			await events.book(source, {
				kind: "discovery",
				key: "pickup",
				resource: "holds",
				revision: null,
				cursor: 1,
				expiresAt: new Date(Date.now() + 180000),
				reason: "Maintain my library hold.",
			});
			const data = facts(trial);
			const body = JSON.stringify(data);
			const revision = digest(body);
			const change = {
				id: revision,
				resource: trial === "noise" ? "catalog" : "holds",
				version: 2,
				occurredAt: new Date(),
				parent: null,
			};
			await db`insert into snapshot values(${revision},${body})`;
			await db`create table catalog(revision text primary key, available jsonb not null)`;
			await db`insert into catalog values(${revision},${JSON.stringify(data.choices)}::text::jsonb)`;
			const signature = createHmac("sha256", key)
				.update(envelope(source, change))
				.digest();
			const signal = new AbortController().signal;
			let calls = 0;
			let usage: DiscoveryUsage | null = null;
			let now = Date.now();
			const observed: { notifyAllowed: boolean; proposal: Proposal }[] = [];
			function service(client: SQL, ownerSession?: string) {
				return createAgent(
					{
						db: client,
						clock: () => new Date(now),
						key: () => key,
						leaseMs: 5000,
						start() {
							throw Error("Unexpected assigned task");
						},
						discovery: {
							maximum: 1,
							ownerSession,
							lookupUsage: trial === "usage" ? async () => usage : undefined,
							ownerDecision:
								trial === "off" ? undefined : pickupDecision(source.personId),
							async read(id) {
								const [row] =
									await client`select body from snapshot where revision=${id}`;
								return row?.body ?? null;
							},
							async decide(input, _signal, request) {
								calls++;
								const [prior] =
									await client`select location from pickup where owner_id=${source.personId}`;
								const notifyAllowed = input.notifyAllowed === true;
								const proposal = structuredClone(
									await decide({
										...JSON.parse(input.body),
										previous: prior.location,
										notifyAllowed,
										revision: input.revision,
									}),
								);
								observed.push({ notifyAllowed, proposal });
								if (trial === "usage") {
									usage = { ...request, actual: 1 };
									throw Error("Decision response lost");
								}
								if (trial === "notify-lost")
									await client`update identity_goal set notify=false`;
								if (trial === "revoked")
									await client`update identity_source set active=false`;
								if (trial === "stale")
									await client`update catalog set available='["South","West"]'::jsonb where revision=${revision}`;
								if (trial === "expired") now += 200000;
								if (trial === "missing")
									await client`delete from snapshot where revision=${revision}`;
								return { ...proposal, actual: 1 };
							},
						},
					},
					direct,
					{
						file: {
							async export() {
								throw Error("Unexpected read");
							},
						},
					},
					source,
				);
			}
			const agent = service(db);
			const { wakes } = await agent.receive(change, signature);
			const statuses = await Promise.all(
				Array.from(
					{ length: trial === "concurrent" ? 6 : 1 },
					async () => (await service(db).dispatch(signal)).status,
				),
			);
			const initialCalls = calls;
			const fresh = await reopen();
			if (afterRequest) {
				await fresh.file(
					`${import.meta.dir}/../../../apps/worker/migrations/024_owner_resolution.sql`,
				);
				if (statuses.includes("requested"))
					await afterRequest(
						fresh,
						wakes[0],
						revision,
						(session) => service(fresh, session),
						direct,
						source,
					);
			}
			const replacement = service(fresh);
			if (trial === "usage") {
				const [held] =
					await fresh`select operation_id,held::int from billing_usage`;
				assert.equal(held.held, 1);
				assert.equal(
					await replacement.reconcileDiscovery(held.operation_id),
					"settled",
				);
			}
			const replay = await (async () => {
				try {
					assert.deepEqual(
						(await replacement.receive(change, signature)).wakes,
						[],
					);
				} catch (error) {
					if (!(error instanceof ExecutionDenied)) throw error;
				}
				try {
					return (await replacement.dispatch(signal)).status;
				} catch (error) {
					if (!(error instanceof ExecutionDenied)) throw error;
					return "denied";
				}
			})();
			assert.equal(calls, initialCalls);
			const final = await reopen();
			const requests = await final<
				{
					owner: string;
					revision: string;
					question: string;
					choices: string[];
				}[]
			>`select owner_id as owner,revision,question,choices from worker_owner_decision`;
			if (requests.length) {
				assert.equal(requests.length, 1);
				const [saved] = await final`select batch from worker_owner_decision`;
				assert.equal(saved.batch, wakes[0]);
				assert.equal(requests[0].revision, revision);
				assert.equal(requests[0].owner, source.personId);
			}
			const journal = await final`select * from worker_discovery`;
			const charges =
				await final`select spent::int,held::int,operation_id,grant_revision from billing_usage`;
			const effects = await final`select * from local_effect`;
			const balances =
				await final`select kind,spent,reserved,available from billing_balances where resource='tokens' order by kind`;
			assert.deepEqual(
				balances.map((row: { kind: string }) => row.kind),
				["person", "workspace"],
			);
			for (const balance of balances) {
				assert.equal(balance.spent, charges[0]?.spent ?? 0);
				assert.equal(balance.reserved, charges[0]?.held ?? 0);
				assert.ok(balance.available >= 0);
			}
			assert.equal(charges.length, calls);
			assert.equal(journal.length, wakes.length);
			if (calls) {
				assert.equal(journal[0].operation, charges[0].operation_id);
				assert.equal(charges[0].grant_revision, source.grantRevision);
				assert.equal(journal[0].batch, wakes[0]);
				assert.equal(journal[0].revision, revision);
			}
			return {
				...(afterRequest
					? {
							resolutions: [
								...(await final`select batch,revision,choice from worker_owner_resolution`),
							],
						}
					: {}),
				wakes: wakes.length,
				state: journal[0]?.state ?? null,
				calls,
				notifyAllowed: observed[0]?.notifyAllowed ?? null,
				proposal: observed[0]?.proposal ?? null,
				status:
					statuses.find((s) => !["idle", "pending"].includes(s)) ?? statuses[0],
				statuses,
				replay,
				spent: Number(charges[0]?.spent ?? 0),
				held: Number(charges[0]?.held ?? 0),
				note: journal[0]?.note ?? null,
				requests: [...requests],
				revision,
				deliveries: effects.length,
			};
		},
	);
}
