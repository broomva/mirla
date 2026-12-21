import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { envelope } from "../../../packages/commitments/events";
import { recordTopicDecision } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { pickupDecision, preparePickup } from "./agent-owner";
import { withPickup } from "./discovery-fixture";

type Trial =
	| "useful"
	| "noise"
	| "unchanged"
	| "private"
	| "revoked"
	| "changed"
	| "default"
	| "unfunded"
	| "limited"
	| "incomplete"
	| "quiet"
	| "declined"
	| "route"
	| "link"
	| "newer"
	| "failure"
	| "concurrent"
	| "backoff"
	| "stale"
	| "invalid";
export type Decide = (facts: {
	current: string;
	choices: string[];
	notifyAllowed: boolean;
}) => Promise<{ note: string | null; ask?: string[]; notify?: true }>;

export async function prepareOutreach(
	db: SQL,
	source: Execution,
	limit: number,
	trial: Trial = "useful",
) {
	const key = randomBytes(32);
	const direct = await preparePickup(db, source, key, limit);
	const root = `${import.meta.dir}/../../../`;
	for (const file of [
		"agents/migrations/011_agents",
		"delivery/migrations/015_delivery",
		"delivery/migrations/025_attention",
		"delivery/migrations/026_backoff",
		"delivery/migrations/027_topics",
	])
		await db.file(`${root}packages/${file}.sql`);
	await db.file(`${root}apps/worker/migrations/028_discovery_delivery.sql`);
	for (const execution of [direct, source]) {
		const [actor] =
			await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${execution.executionId},i.person_id,i.agent_id,i.revision from agent_roster r join agent_identity i on i.agent_id=r.primary_id where r.person_id=${source.personId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
		assert(actor?.agentId);
		Object.assign(execution, actor);
	}
	const topic = crypto.randomUUID();
	const [link] =
		await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','local','synthetic','local-proof') returning link_id`;
	await db`insert into delivery_attention(person_id,starts_at,ends_at,allowance,history_complete,response_seconds,backoff_seconds)
 values('owner',now()-interval '1 minute',now()+interval '1 hour',${trial === "backoff" ? 2 : 1},${trial !== "incomplete"},60,60)`;
	await db`insert into delivery_topic values('owner',${topic},true)`;
	await db`insert into delivery_discovery_policy(subscription,allowed,link,channel,topic,opens_at,closes_at,zone)
 select id,true,${link.link_id},'local',${topic},now()-interval '1 minute',now()+interval '1 hour','UTC' from personal_commitment`;
	if (trial === "quiet")
		await db`update delivery_discovery_policy set quiet_start='00:00',quiet_end='00:00'`;
	if (trial === "declined")
		assert(
			await recordTopicDecision(db, {
				personId: "owner",
				sessionId: "local",
				topicId: topic,
				eventId: crypto.randomUUID(),
				ordinal: 1,
				action: "decline",
			}),
		);
	if (trial === "failure") {
		await db`create function refuse() returns trigger language plpgsql as $$ begin raise exception 'Local destination down'; end $$`;
		await db`create trigger refuse before insert on delivery_discovery_receipt for each row execute function refuse()`;
	}
	return { key, direct, link };
}

export function runAgentOutreach(decide: Decide, trial: Trial = "useful") {
	const twice = trial === "backoff" || trial === "limited";
	const limit = trial === "unfunded" ? 0 : twice ? 2 : 1;
	return withPickup(
		true,
		trial !== "private",
		limit,
		async (db, source, reopen) => {
			const { key, direct, link } = await prepareOutreach(
				db,
				source,
				limit,
				trial,
			);
			const proposals: Awaited<ReturnType<Decide>>[] = [];
			const signal = new AbortController().signal;
			function connect(client: SQL): ReturnType<typeof createAgent> {
				return createAgent(
					{
						db: client,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 5000,
						start() {
							throw Error("Unexpected assigned work");
						},
						discovery: {
							maximum: 1,
							outreach: trial !== "default",
							ownerDecision: pickupDecision("owner"),
							async read(id) {
								const [row] =
									await client`select body from snapshot where revision=${id}`;
								return row?.body ?? null;
							},
							async decide(input) {
								const proposal = structuredClone(
									await decide({
										...JSON.parse(input.body),
										notifyAllowed: input.notifyAllowed === true,
									}),
								);
								proposals.push(proposal);
								if (trial === "revoked")
									await client`update identity_source set active=false`;
								if (trial === "link")
									await client`update identity_link set revoked_at=clock_timestamp()`;
								if (trial === "newer") {
									const later = {
										id: digest("later"),
										resource: "holds",
										version: 4,
										occurredAt: new Date(),
										parent: null,
									};
									const signature = createHmac("sha256", key)
										.update(envelope(source, later))
										.digest();
									assert.deepEqual(
										(await connect(client).receive(later, signature)).wakes,
										[],
									);
								}
								if (trial === "route")
									await client`update delivery_discovery_policy set allowed=false`;
								if (trial === "changed")
									await client`update identity_goal set notify=false`;
								if (trial === "stale")
									await client`update catalog set available='[]'::jsonb`;
								return { ...proposal, actual: 1 };
							},
						},
					},
					direct,
					{
						file: {
							async export() {
								throw Error("Unexpected file read");
							},
						},
					},
					source,
				);
			}
			const agent = connect(db);
			assert.equal((await agent.dispatch(signal)).status, "idle");
			const results = [];
			for (const version of twice ? [2, 3] : [2]) {
				const choices = version === 2 ? ["East", "West"] : ["West", "South"];
				const body = JSON.stringify({
					current: trial === "unchanged" ? "North" : "Closed",
					choices,
				});
				const id = digest(body);
				await db`insert into snapshot values(${id},${body})`;
				await db`insert into catalog values(${id},${JSON.stringify(choices)}::text::jsonb)`;
				const change = {
					id,
					resource: trial === "noise" ? "other" : "holds",
					version,
					occurredAt: new Date(),
					parent: null,
				};
				const sign = createHmac("sha256", key)
					.update(envelope(source, change))
					.digest();
				if (trial === "invalid") {
					sign[0] ^= 1;
					await assert.rejects(
						agent.receive(change, sign),
						/Invalid signature/,
					);
					continue;
				}
				const { wakes } = await agent.receive(change, sign);
				// Only a source wake runs the host. No request mode or owner input.
				const statuses = await Promise.all(
					wakes.flatMap(() =>
						Array.from(
							{ length: trial === "concurrent" ? 4 : 1 },
							async () => (await agent.dispatch(signal)).status,
						),
					),
				);
				results.push({ change, sign, wakes, statuses });
			}
			const before = proposals.length;
			const fresh = await reopen();
			const original =
				await fresh`select * from delivery_discovery_receipt order by version`;
			const replacement = connect(fresh);
			let replay: string;
			try {
				for (const { change, sign } of results)
					assert.deepEqual((await replacement.receive(change, sign)).wakes, []);
				replay = (await replacement.dispatch(signal)).status;
			} catch (error) {
				if (!(error instanceof ExecutionDenied)) throw error;
				replay = "denied";
			}
			assert.equal(proposals.length, before);
			const audit = await reopen();
			const work =
				await audit`select w.*,u.spent::int,u.held::int,q.question,q.choices from worker_discovery w left join billing_usage u on u.operation_id=w.operation left join worker_owner_decision q using(batch) order by w.version`;
			const receipts =
				await audit`select * from delivery_discovery_receipt order by version`;
			assert.deepEqual([...receipts], [...original]);
			const [counts] =
				await audit`select (select count(*)::int from commitment_task) as tasks,(select count(*)::int from commitment_goal) as goals,(select count(*)::int from billing_usage) as charges,(select count(*)::int from delivery_receipt) as assigned`;
			assert.deepEqual(
				{ ...counts },
				{ tasks: 0, goals: 0, charges: before, assigned: 0 },
			);
			assert.equal(work.length, results.flatMap((r) => r.wakes).length);
			for (const row of work) {
				const event: (typeof results)[number] | undefined = results.find(
					(r) => r.change.version === row.version,
				);
				assert.equal(row.batch, event?.wakes[0]);
				assert.equal(row.revision, event?.change.id);
				assert.equal(row.agent_id, source.agentId);
				if (row.operation) {
					assert.equal(row.operation, `discovery/${row.batch}`);
					assert.equal(row.spent, 1);
					assert.equal(row.held, 0);
				}
			}
			for (const receipt of receipts) {
				const saved = work.find(
					(row: { batch: string }) => row.batch === receipt.batch,
				);
				assert(saved?.question && saved.state === "done");
				assert.equal(saved.revision, receipt.revision);
				assert.equal(saved.version, receipt.version);
				assert.equal(receipt.operation_id, saved.operation);
				assert.equal(receipt.agent_id, direct.agentId);
				assert.equal(receipt.link, link.link_id);
				assert.equal(receipt.channel, "local");
				assert.equal(receipt.suggestion_person, "owner");
				assert.equal(
					receipt.notice,
					"A decision is waiting. Review your private request.",
				);
			}
			return {
				wakes: results.flatMap((r) => r.wakes).length,
				proposals,
				statuses: results.flatMap((r) => r.statuses),
				replay,
				work: [...work],
				receipts: [...receipts],
			};
		},
	);
}
