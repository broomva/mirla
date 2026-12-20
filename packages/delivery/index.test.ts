import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL, type TransactionSQL } from "bun";
import { Billing } from "../billing";
import { Goals } from "../commitments/goals";
import type { Execution } from "../identity";
import {
	Delivery,
	type Judgment,
	recordOfferReply,
	recordTopicDecision,
} from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `delivery_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let db: SQL, admin: SQL, goals: Goals, delivery: Delivery;
const artifact = "Review the revised itinerary";
const notice: Judgment = {
	work: false,
	notify: true,
	reason: "The owner requested time changes",
	changed: "Earlier departure",
	whyNow: "Booking closes today",
	nextDecision: "Accept the change?",
};

async function duringRosterWait<T>(
	person: string,
	attempt: () => Promise<T>,
	change: (tx: TransactionSQL) => Promise<void>,
) {
	let pending: Promise<T> | undefined;
	let settled = false;
	try {
		await db.begin(async (tx) => {
			await tx`select 1 from agent_roster where person_id=${person} for update`;
			pending = attempt();
			void pending.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			const end = Date.now() + 3000;
			while (true) {
				await tx`select pg_stat_clear_snapshot()`;
				const [blocked] =
					await tx`select 1 from pg_locks l join pg_stat_activity a on a.pid=l.pid
 where not l.granted and pg_backend_pid()=any(pg_blocking_pids(l.pid))
 and a.datname=current_database() and a.wait_event_type='Lock'
 and a.query ilike '%agent_roster%' and a.query ilike '%for share%' limit 1`;
				if (blocked) break;
				if (settled || Date.now() > end)
					throw Error("Delivery did not block on agent_roster FOR SHARE");
				await Bun.sleep(5);
			}
			await change(tx);
		});
	} catch (error) {
		await pending?.catch(() => {});
		throw error;
	}
	if (!pending) throw Error("Missing delivery attempt");
	return pending;
}

async function assigned(e: Execution, agentId?: string): Promise<Execution> {
	const [binding] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${e.executionId},i.person_id,i.agent_id,i.revision from agent_identity i join agent_roster r using(person_id)
 where i.person_id=${e.personId} and i.agent_id=coalesce(${agentId ?? null}::uuid,r.primary_id)
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
	if (!binding) throw Error("No assignment");
	return { ...e, ...binding };
}
async function fileSource(e: Execution, sourceSession: string) {
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values(${e.personId},${e.workspaceId},${e.goalId},'files')`;
	const [sourceRow] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),${sourceSession}
 from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 where a.goal_id=${e.goalId} and s.source_id='files'
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	return assigned(sourceRow, e.agentId);
}

async function fixture(agentId?: string, person = "owner") {
	const goal = crypto.randomUUID();
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at) values(${person},'space',${goal},true,true,true,now()+interval '1 day')`;
	const [row] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,${person === "owner" ? "session" : person} from identity_authority where goal_id=${goal}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const e = await assigned(row, agentId);
	const task = await goals.create(
		e,
		{
			outcome: "Review itinerary",
			success: "Updated",
			stop: "Confirmed",
			audience: "owner",
			inputs: {},
			capabilities: ["notify", "initiative"],
		},
		new Date(Date.now() + 3600000),
		"toolCalls",
		30,
	);
	const claim = await goals.claim(e, task, 1, 60000);
	if (!claim) throw Error("Missing claim");
	const l = claim.lease;
	const [policy] =
		await db`insert into delivery_policy(goal,evidence,previous,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
 select g.id,'revision-two','revision-one','Only time changes','In a meeting',true,l.link_id,l.channel,now()-interval '2 hours',now()+interval '1 hour',now()+interval '1 hour','America/Bogota'
 from commitment_goal g cross join identity_link l where g.goal_id=${goal} and l.person_id=${person} and l.channel='chat' returning goal`;
	const key = policy.goal as string;
	async function save(j: Judgment = notice) {
		const review = await delivery.review(e);
		return delivery.save(e, l, review.revision, artifact, j);
	}
	async function reserve() {
		const id = crypto.randomUUID();
		if (!(await goals.start(e, l, id, "notify", 1))) throw Error("Unavailable");
		return {
			id,
			signal: new AbortController().signal,
			maximum: 1,
			guard: async () => {},
		};
	}
	async function recover(id: string) {
		return goals.recover(id, async (op) => {
			const proof = await new Delivery(db).lookup(op);
			if (!proof || !("evidence" in proof.result)) return null;
			return { actual: proof.actual, evidence: proof.result.evidence };
		});
	}
	async function attempt(
		j: Judgment = notice,
		mode: "accept" | "reject" = "accept",
	) {
		const result = await save(j);
		const d = await reserve();
		const receipt = await delivery.tool(e, l, result, mode).run(artifact, d);
		expect(await recover(d.id)).toBe(receipt.evidence);
		return JSON.parse(receipt.evidence).outcome;
	}
	async function accepted() {
		return (
			await db`select operation_id from delivery_receipt where goal=${key} and outcome='accepted'`
		).length;
	}
	return { e, l, key, save, reserve, recover, attempt, accepted };
}

describe.skipIf(!socket)("PA-02/10/16 synthetic delivery", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL({ ...options, max: 3 });
		goals = new Goals(db);
		delivery = new Delivery(db);
		for (const file of [
			"identity/migrations/001_identity.sql",
			"billing/migrations/002_billing.sql",
			"commitments/goals/migrations/005_goals.sql",
			"commitments/goals/migrations/008_event_order.sql",
			"agents/migrations/011_agents.sql",
			"agents/migrations/014_agent_limits.sql",
			"delivery/migrations/015_delivery.sql",
			"agents/migrations/016_handoffs.sql",
			"delivery/migrations/025_attention.sql",
			"delivery/migrations/026_backoff.sql",
			"delivery/migrations/027_topics.sql",
		])
			await db.file(`${import.meta.dir}/../${file}`);
		await db
			.unsafe(`insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true),('other','Other','other@example.test',true);
insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
insert into identity_person(person_id,work,notify,initiative) values('owner',true,true,true);
insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,true,true);
insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
insert into identity_link(person_id,channel,subject,proof_id) values('owner','chat','one','a'),('owner','second','two','b'),('other','chat','three','c');`)
			.simple();
		const billing = new Billing(db);
		await billing.setLimit("person", "owner", "toolCalls", 100);
		await billing.setLimit("workspace", "space", "toolCalls", 100);
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	async function personWindow(complete = true, allowance = 1) {
		const id = crypto.randomUUID();
		await db`insert into "user"(id,name,email,"emailVerified") values(${id},'Owner',${`${id}@example.test`},true)`;
		await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${id},now()+interval '1 day',${id},now(),${id})`;
		await db`insert into identity_person(person_id,work,notify,initiative) values(${id},true,true,true)`;
		await db`insert into identity_member(person_id,workspace_id,role) values(${id},'space','owner')`;
		await db`insert into identity_link(person_id,channel,subject,proof_id) values(${id},'chat',${id},${id}),(${id},'alternate',${id},${crypto.randomUUID()})`;
		await new Billing(db).setLimit("person", id, "toolCalls", 30);
		await db`insert into delivery_attention values(${id},now()-interval '1 hour',now()+interval '1 hour',${allowance},${complete})`;
		return id;
	}
	async function suggestion(person: string) {
		const f = await fixture(undefined, person);
		await db`update delivery_policy set optional_suggestion=true,evidence=${f.key} where goal=${f.key}`;
		return f;
	}

	async function register(
		personId: string,
		topicId: string = crypto.randomUUID(),
	) {
		await db`insert into delivery_topic values(${personId},${topicId},true)`;
		const decline = {
			personId,
			sessionId: personId,
			topicId,
			eventId: crypto.randomUUID(),
			ordinal: 1,
			action: "decline" as const,
		};
		const reopen = {
			...decline,
			eventId: crypto.randomUUID(),
			ordinal: 2,
			action: "reopen" as const,
			declineId: decline.eventId,
		};
		async function offer(agent?: string) {
			const f = await fixture(agent, personId);
			await db`update delivery_policy set optional_suggestion=true,offer_topic=${topicId},evidence=${f.key} where goal=${f.key}`;
			return f;
		}
		return { decline, reopen, offer };
	}

	test("A6 a decline follows the person across agents, goals, routes and a reset", async () => {
		const person = await personWindow();
		const { decline, reopen, offer } = await register(person);
		expect(await (await offer()).attempt()).toBe("accepted");
		expect(await recordTopicDecision(db, decline)).toBe(true);
		await db`update delivery_attention set starts_at=clock_timestamp() where person_id=${person}`;
		const [peer] =
			await db`insert into agent_identity(person_id,name,responsibility,initiative) values(${person},'Scout','Research',true) returning agent_id`;
		const f = await offer(peer.agent_id);
		await db`update delivery_policy set proactive_agent=${peer.agent_id},channel='alternate',link=(select link_id from identity_link where person_id=${person} and channel='alternate') where goal=${f.key}`;
		const result = await f.save(),
			op = await f.reserve();
		const fresh = new SQL(options);
		try {
			const service = new Delivery(fresh);
			await expect(
				service.tool(f.e, f.l, result, "lose-response").run(artifact, op),
			).rejects.toThrow("Unknown delivery outcome");
			expect(await f.recover(op.id)).toContain("limited");
			expect((await service.lookup(op.id))?.result).toMatchObject({
				deferred: true,
			});
			expect((await service.retrieve(f.e, result))?.artifact).toBe(artifact);
			const other = await register(await personWindow(), decline.topicId);
			expect(await (await other.offer()).attempt()).toBe("accepted");
			const separate = await register(person);
			expect(await (await separate.offer()).attempt()).toBe("accepted");
			expect(await recordTopicDecision(fresh, reopen)).toBe(true);
			expect(await f.accepted()).toBe(0);
			expect(await f.attempt()).toBe("limited");
			await db`update delivery_attention set starts_at=clock_timestamp() where person_id=${person}`;
			expect(await f.attempt()).toBe("accepted");
			expect(await f.recover(op.id)).toContain("limited");
			expect(await f.accepted()).toBe(1);
			expect(
				await db`select from billing_usage where person_id=${person} and (spent<>0 or held<>0 or state<>'settled')`,
			).toHaveLength(0);
		} finally {
			await fresh.close();
		}
	});

	test("A7 replay, reordering and incomplete proof cannot reopen a newer decline", async () => {
		const person = await personWindow();
		const { decline, reopen, offer } = await register(person);
		expect(await recordTopicDecision(db, reopen)).toBe(false);
		expect(await recordTopicDecision(db, decline)).toBe(true);
		expect(await recordTopicDecision(db, reopen)).toBe(true);
		const later = { ...decline, eventId: crypto.randomUUID(), ordinal: 4 };
		expect(await recordTopicDecision(db, later)).toBe(true);
		const valid = {
			...reopen,
			eventId: crypto.randomUUID(),
			ordinal: 5,
			declineId: later.eventId,
		};
		for (const stale of [
			reopen,
			{ ...valid, ordinal: 3 },
			{ ...valid, declineId: decline.eventId },
			{ ...valid, eventId: reopen.eventId },
			{ ...valid, sessionId: await personWindow() },
		]) {
			expect(await recordTopicDecision(db, stale)).toBe(false);
		}
		const f = await offer();
		expect(await f.attempt()).toBe("limited");
		expect(await (await suggestion(person)).attempt()).toBe(
			"attention_pending",
		);
		const unknown = await suggestion(person);
		await db`update delivery_policy set offer_topic=gen_random_uuid() where goal=${unknown.key}`;
		expect(await unknown.attempt()).toBe("attention_pending");
		expect(await recordTopicDecision(db, { ...valid, declineId: "" })).toBe(
			false,
		);
		await db`update delivery_topic set history_complete=false where person_id=${person}`;
		expect(await recordTopicDecision(db, valid)).toBe(false);
		expect(await f.attempt()).toBe("attention_pending");
		await db`update delivery_topic set history_complete=true where person_id=${person}`;
		await db`update "session" set "expiresAt"=now() where id=${person}`;
		expect(await recordTopicDecision(db, valid)).toBe(false);
		expect(
			await db`select from delivery_topic_decision where person_id=${person}`,
		).toHaveLength(3);
	});

	test("A7 require an active owner, canonical events and current transaction snapshots", async () => {
		const person = await personWindow();
		const { decline, reopen } = await register(person);
		for (const invalid of [
			{ ...decline, ordinal: 0 },
			{ ...decline, ordinal: Number.MAX_SAFE_INTEGER + 1 },
			{ ...decline, eventId: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" },
		]) {
			expect(await recordTopicDecision(db, invalid)).toBe(false);
		}
		const isolated = new SQL({ ...options, max: 1 });
		try {
			await isolated`set default_transaction_isolation='repeatable read'`;
			expect(await recordTopicDecision(isolated, decline)).toBe(false);
		} finally {
			await isolated.close();
		}
		await db`update identity_person set paused=true where person_id=${person}`;
		expect(await recordTopicDecision(db, decline)).toBe(false);
		await db`update identity_person set paused=false where person_id=${person}`;
		expect(await recordTopicDecision(db, decline)).toBe(true);
		await db`update identity_person set paused=true where person_id=${person}`;
		expect(await recordTopicDecision(db, reopen)).toBe(false);
	});

	test("A7 storage binds reopening to one decline for the same person and topic", async () => {
		const person = await personWindow();
		const { decline, reopen } = await register(person);
		const other = await register(person),
			foreign = await register(await personWindow(), decline.topicId);
		expect(await recordTopicDecision(db, decline)).toBe(true);
		async function invalid(
			personId: string,
			topicId: string,
			declineId: string,
		) {
			await expect(db`insert into delivery_topic_decision(person_id,topic_id,event_id,ordinal,action,decline_id)
 values(${personId},${topicId},gen_random_uuid(),3,'reopen',${declineId})`).rejects.toThrow();
		}
		await invalid(person, other.decline.topicId, decline.eventId);
		await invalid(foreign.decline.personId, decline.topicId, decline.eventId);
		expect(await recordTopicDecision(db, reopen)).toBe(true);
		await invalid(person, decline.topicId, decline.eventId);
		await invalid(person, decline.topicId, reopen.eventId);
	});
	test("A6 topic decisions cannot grant contact, satisfy backoff or block an authorized reply or alert", async () => {
		const person = await configured(4);
		const { decline, reopen, offer } = await register(person);
		const original = await offer();
		expect(await original.attempt()).toBe("accepted");
		expect(await recordTopicDecision(db, decline)).toBe(true);
		const direct = await offer();
		await db`update delivery_policy set reply_execution=${direct.e.executionId},reply_fence=${direct.l.fence} where goal=${direct.key}`;
		expect(await direct.attempt()).toBe("accepted");
		const alert = await fixture(undefined, person);
		expect(await alert.attempt()).toBe("accepted");
		expect(await recordTopicDecision(db, reopen)).toBe(true);
		const next = await offer();
		expect(await next.attempt()).toBe("limited");
		expect(await recordOfferReply(db, await proof(person, original.key))).toBe(
			true,
		);
		await db`update delivery_policy set allowed=false where goal=${next.key}`;
		expect(await next.attempt()).toBe("denied");
		expect(await (await offer()).attempt()).toBe("accepted");
	});

	test("A6 a dispatch queued behind a decline observes the committed decision", async () => {
		const person = await personWindow();
		const { decline, offer } = await register(person);
		const f = await offer(),
			result = await f.save(),
			op = await f.reserve();
		let decision: Promise<boolean> | undefined,
			send: Promise<unknown> | undefined;
		await db.begin(async (tx) => {
			await tx`select from delivery_topic where person_id=${person} for update`;
			async function blocked(query: string) {
				const end = Date.now() + 3000;
				do {
					await tx`select pg_stat_clear_snapshot()`;
					const [row] =
						await tx`select from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike ${query}`;
					if (row) return;
					await Bun.sleep(5);
				} while (Date.now() < end);
				throw Error(`Expected blocked query ${query}`);
			}
			decision = recordTopicDecision(db, decline);
			await blocked("%from delivery_topic%for share%");
			send = delivery.tool(f.e, f.l, result).run(artifact, op);
			await blocked("%from delivery_attention%for update%");
		});
		expect(await decision).toBe(true);
		expect(await send).toMatchObject({ deferred: true });
		expect(await f.recover(op.id)).toContain("limited");
		expect(await f.accepted()).toBe(0);
	}, 10000);
	async function configured(allowance = 1) {
		const person = await personWindow(true, allowance);
		await db`update delivery_attention set response_seconds=60,backoff_seconds=120 where person_id=${person}`;
		return person;
	}
	async function proof(personId: string, goal: string) {
		const [row] =
			await db`select operation_id as "operationId",link_id as "linkId"
 from delivery_receipt cross join identity_link where goal=${goal} and person_id=${personId}
 and identity_link.channel='alternate' order by recorded_at desc limit 1`;
		return {
			personId,
			operationId: row.operationId as string,
			linkId: row.linkId as string,
			replyId: crypto.randomUUID(),
		};
	}
	test("A6 reset cannot bypass unanswered offer wait", async () => {
		const person = await configured();
		const first = await suggestion(person);
		const result = await first.save(),
			op = await first.reserve();
		await expect(
			delivery
				.tool(first.e, first.l, result, "lose-response")
				.run(artifact, op),
		).rejects.toThrow("Unknown delivery outcome");
		await db`update delivery_attention set starts_at=clock_timestamp() where person_id=${person}`;
		const [peer] =
			await db`insert into agent_identity(person_id,name,responsibility,initiative) values(${person},'Scout','Research',true) returning agent_id`;
		const next = await fixture(peer.agent_id, person);
		await db`update delivery_policy set optional_suggestion=true,proactive_agent=${peer.agent_id},
 channel='alternate',link=(select link_id from identity_link where channel='alternate' and person_id=${person}) where goal=${next.key}`;
		expect(await next.attempt()).toBe("limited");
		expect(await first.recover(op.id)).toContain("accepted");
		expect(await first.recover(op.id)).toContain("accepted");
		expect(await first.accepted()).toBe(1);
		expect((await delivery.retrieve(first.e, result))?.artifact).toBe(artifact);
		expect(await (await suggestion(await configured())).attempt()).toBe(
			"accepted",
		);
		// Shift only this disposable destination clock. The extra wait survives timeout.
		await db`update delivery_receipt set recorded_at=clock_timestamp()-interval '61 seconds' where operation_id=${op.id}`;
		expect(await next.attempt()).toBe("limited");
		const reply = await proof(person, first.key);
		expect(await recordOfferReply(db, reply)).toBe(true);
		await db`update delivery_offer_reply r set received_at=s.recorded_at+interval '60 seconds' from delivery_receipt s where s.operation_id=r.operation_id and r.operation_id=${op.id}`;
		expect(await next.attempt()).toBe("limited");
		await db`update delivery_receipt set recorded_at=clock_timestamp()-interval '180 seconds' where operation_id=${op.id}`;
		expect(await next.accepted()).toBe(0);
		expect(await next.attempt()).toBe("accepted");
		expect(
			await db`select from billing_usage where person_id=${person} and (spent<>0 or held<>0 or state<>'settled')`,
		).toHaveLength(0);
	});
	test("A7 only a correlated timely response ends the wait and never grants capacity", async () => {
		const person = await configured();
		const first = await suggestion(person);
		expect(await first.attempt()).toBe("accepted");
		const reply = await proof(person, first.key);
		const other = await configured();
		const [foreign] =
			await db`select link_id from identity_link where person_id=${other}`;
		expect(
			await recordOfferReply(db, { ...reply, linkId: foreign.link_id }),
		).toBe(false);
		expect(
			await recordOfferReply(db, {
				...reply,
				personId: other,
				linkId: foreign.link_id,
			}),
		).toBe(false);
		expect(
			await recordOfferReply(db, {
				...reply,
				operationId: crypto.randomUUID(),
			}),
		).toBe(false);
		const direct = await suggestion(person);
		await db`update delivery_policy set reply_execution=${direct.e.executionId},reply_fence=${direct.l.fence} where goal=${direct.key}`;
		expect(await direct.attempt()).toBe("accepted");
		expect(await recordOfferReply(db, await proof(person, direct.key))).toBe(
			false,
		);
		const next = await suggestion(person);
		expect(await next.attempt()).toBe("limited");
		expect(await recordOfferReply(db, await proof(person, next.key))).toBe(
			false,
		);
		expect(await recordOfferReply(db, reply)).toBe(true);
		expect(await recordOfferReply(db, reply)).toBe(false);
		expect(await next.attempt()).toBe("limited");
		await db`update delivery_attention set starts_at=clock_timestamp(),history_complete=false where person_id=${person}`;
		expect(await next.attempt()).toBe("attention_pending");
		await db`update delivery_attention set history_complete=true where person_id=${person}`;
		expect(await next.attempt()).toBe("accepted");
		const second = await proof(person, next.key);
		expect(
			await recordOfferReply(db, { ...second, replyId: reply.replyId }),
		).toBe(false);
		await db`update delivery_attention set starts_at=clock_timestamp() where person_id=${person}`;
		expect(await (await suggestion(person)).attempt()).toBe("limited");
		await db`update identity_link set revoked_at=now() where link_id=${second.linkId}`;
		expect(await recordOfferReply(db, second)).toBe(false);
	});
	test("A6 a timely response cannot clear a different outstanding offer", async () => {
		const person = await personWindow(true, 3);
		const first = await suggestion(person),
			second = await suggestion(person);
		expect(await first.attempt()).toBe("accepted");
		expect(await second.attempt()).toBe("accepted");
		await db`update delivery_attention set response_seconds=60,backoff_seconds=120 where person_id=${person}`;
		expect(await recordOfferReply(db, await proof(person, second.key))).toBe(
			true,
		);
		const next = await suggestion(person);
		expect(await next.attempt()).toBe("limited");
		expect(await recordOfferReply(db, await proof(person, first.key))).toBe(
			true,
		);
		expect(await next.attempt()).toBe("accepted");
	});
	test("A6 competing offers share a wait even with spare allowance", async () => {
		const person = await configured(3);
		const a = await suggestion(person),
			b = await suggestion(person);
		expect((await Promise.all([a.attempt(), b.attempt()])).sort()).toEqual([
			"accepted",
			"limited",
		]);
		const direct = await suggestion(person);
		await db`update delivery_policy set reply_execution=${direct.e.executionId},reply_fence=${direct.l.fence},allowed=false where goal=${direct.key}`;
		expect(await direct.attempt()).toBe("denied");
		await expect(
			db`update delivery_attention set backoff_seconds=null where person_id=${person}`,
		).rejects.toThrow();
		await expect(
			db`update delivery_attention set response_seconds=0 where person_id=${person}`,
		).rejects.toThrow();
	});
	for (const enabled of [false, true]) {
		test(`A6/A7/A38 cross-goal lost acknowledgements, attention enabled=${enabled}`, async () => {
			const person = await personWindow();
			const make = () =>
				enabled ? suggestion(person) : fixture(undefined, person);
			const a = await make(),
				b = await make();
			await db`update delivery_policy set evidence='second-change' where goal=${b.key}`;
			const entries = await Promise.all(
				[a, b].map(async (f, i) => ({
					f,
					result: await f.save({ ...notice, changed: `Trip ${i}` }),
					op: await f.reserve(),
				})),
			);
			const replies = await Promise.allSettled(
				entries.map(({ f, result, op }) =>
					delivery.tool(f.e, f.l, result, "lose-response").run(artifact, op),
				),
			);
			for (const reply of replies) {
				if (reply.status !== "rejected") throw Error("Unexpected response");
				expect(reply.reason.message).toBe("Unknown delivery outcome");
			}
			await db.close();
			db = new SQL({ ...options, max: 3 });
			goals = new Goals(db);
			delivery = new Delivery(db);
			const outcomes = [];
			for (const [i, { f, result, op }] of entries.entries()) {
				expect(await delivery.retrieve(f.e, result)).toEqual({
					artifact,
					judgment: { ...notice, changed: `Trip ${i}` },
				});
				const [proof, replay] = await Promise.all([
					f.recover(op.id),
					f.recover(op.id),
				]);
				expect(proof).toEqual(replay);
				const outcome = JSON.parse(proof as string).outcome;
				outcomes.push(outcome);
				await db`update delivery_policy set channel='alternate',link=(select link_id from identity_link where channel='alternate' and person_id=${person}) where goal=${f.key}`;
				expect(await f.attempt()).toBe(
					outcome === "accepted" ? "duplicate" : "limited",
				);
			}
			expect(outcomes.sort()).toEqual([
				"accepted",
				enabled ? "limited" : "accepted",
			]);
			const [audit] =
				await db`select count(*)::int as operations,count(*) filter(where d.outcome='accepted')::int as accepted,
 count(*) filter(where d.suggestion_person=u.person_id and d.outcome='accepted')::int as suggestions,sum(u.spent)::int as spent,sum(u.held)::int as held,
 bool_and(u.state='settled' and not u.invalid) as settled
 from billing_usage u left join delivery_receipt d using(operation_id) where u.person_id=${person}`;
			expect(audit).toEqual({
				operations: 4,
				accepted: enabled ? 1 : 2,
				suggestions: enabled ? 1 : 0,
				spent: 0,
				held: 0,
				settled: true,
			});
			if (!enabled) return;
			expect(await (await suggestion(await personWindow())).attempt()).toBe(
				"accepted",
			);
			await db`update delivery_attention set starts_at=now()-interval '5 minutes',
 ends_at=now()+interval '2 hours' where person_id=${person}`;
			expect(await (await suggestion(person)).attempt()).toBe("limited");
			await db`update delivery_attention set starts_at=clock_timestamp() where person_id=${person}`;
			expect(await (await suggestion(person)).attempt()).toBe("accepted");
			expect(await (await suggestion(person)).attempt()).toBe("limited");
		});
	}
	test("A38 incomplete history never authorizes an optional suggestion", async () => {
		const person = await personWindow(false);
		const f = await suggestion(person);
		const result = await f.save(),
			op = await f.reserve();
		const receipt = await delivery.tool(f.e, f.l, result).run(artifact, op);
		expect(receipt.deferred).toBe(true);
		expect(await f.recover(op.id)).toContain("attention_pending");
		expect((await delivery.lookup(op.id))?.result).toMatchObject({
			deferred: true,
		});
		expect(await f.accepted()).toBe(0);
		await db`update delivery_attention set history_complete=true,starts_at=now()+interval '1 minute' where person_id=${person}`;
		expect(await f.attempt()).toBe("attention_pending");
		await db`update delivery_attention set starts_at=now()-interval '1 hour',ends_at=now() where person_id=${person}`;
		expect(await f.attempt()).toBe("attention_pending");
		await db`delete from delivery_attention where person_id=${person}`;
		expect(await f.attempt()).toBe("attention_pending");
		expect((await delivery.retrieve(f.e, result))?.artifact).toBe(artifact);
		await db`insert into delivery_attention values(${person},now()-interval '1 hour',now()+interval '1 hour',1,true)`;
		expect(await f.attempt()).toBe("accepted");
		expect(await f.recover(op.id)).toContain("attention_pending");
		expect(await f.accepted()).toBe(1);
	});
	test("A38 a fixed transaction snapshot cannot establish current history", async () => {
		const f = await suggestion(await personWindow());
		const result = await f.save();
		const op = await f.reserve();
		const isolated = new SQL({ ...options, max: 1 });
		try {
			await isolated`set default_transaction_isolation='repeatable read'`;
			await isolated`set lock_timeout='1s'`;
			await db.begin(async (tx) => {
				await tx`update delivery_attention set allowance=2 where person_id=${f.e.personId}`;
				const receipt = await new Delivery(isolated)
					.tool(f.e, f.l, result)
					.run(artifact, op);
				expect(receipt.deferred).toBe(true);
			});
		} finally {
			await isolated.close();
		}
		expect(await f.recover(op.id)).toContain("attention_pending");
		expect(await f.accepted()).toBe(0);
		expect(await f.attempt()).toBe("accepted");
	});
	test("A7 the accepted receipt counts before billing reconciliation and after reclassification", async () => {
		const person = await personWindow(true, 2);
		const f = await suggestion(person);
		const saved = await f.save();
		const op = await f.reserve();
		await expect(
			delivery.tool(f.e, f.l, saved, "lose-response").run(artifact, op),
		).rejects.toThrow("Unknown delivery outcome");
		expect(await goals.recover(op.id, async () => null)).toBeNull();
		await db`update delivery_policy set optional_suggestion=false where goal=${f.key}`;
		expect(await (await suggestion(person)).attempt()).toBe("accepted");
		expect(await (await suggestion(person)).attempt()).toBe("limited");
		expect(await f.recover(op.id)).toContain("accepted");
		const [usage] =
			await db`select count(*)::int as n,sum(spent)::int as spent,sum(held)::int as held from billing_usage where person_id=${person}`;
		expect(usage).toEqual({ n: 3, spent: 0, held: 0 });
	});
	test("A6 optional suggestion requires current authority after reservation", async () => {
		const f = await suggestion(await personWindow());
		const result = await f.save();
		const op = await f.reserve();
		await expect(
			delivery.tool(f.e, f.l, result).run(artifact, {
				...op,
				guard: async () => {
					await db`update identity_goal set state='revoked' where goal_id=${f.e.goalId}`;
				},
			}),
		).rejects.toThrow("Goal access denied");
		expect(await f.recover(op.id)).toContain("abandoned");
		expect(await f.accepted()).toBe(0);
	});
	test("A46 only trusted routing can exempt a reply or a required alert", async () => {
		const person = await personWindow(true, 0);
		const f = await suggestion(person);
		const spoof = { ...notice, required: true, reply: true };
		expect(await f.attempt(spoof)).toBe("limited");
		await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence},allowed=false where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set allowed=true where goal=${f.key}`;
		expect(await f.attempt()).toBe("accepted");
		expect(await f.attempt()).toBe("denied");
		const alert = await fixture(undefined, person);
		await db`update delivery_policy set allowed=false where goal=${alert.key}`;
		expect(await alert.attempt()).toBe("denied");
		await db`update delivery_policy set allowed=true where goal=${alert.key}`;
		expect(await alert.attempt()).toBe("accepted");
		expect(
			await db`select from delivery_receipt where suggestion_person=${person} and outcome='accepted'`,
		).toHaveLength(0);
	});
	test("A6 only accepted suggestions consume attention", async () => {
		const person = await personWindow();
		const f = await suggestion(person);
		expect(await f.attempt(notice, "reject")).toBe("rejected");
		await db`update delivery_policy set allowed=false where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set allowed=true,quiet_start='00:00',quiet_end='00:00' where goal=${f.key}`;
		expect(await f.attempt()).toBe("quiet");
		expect(await (await suggestion(person)).attempt()).toBe("accepted");
	});

	test("A43 a sibling cannot inspect the root policy or private result", async () => {
		const f = await fixture();
		const result = await f.save();
		const [agent] =
			await db`insert into agent_identity(person_id,name,responsibility,initiative) values('owner','Sibling','Separate work',true) returning agent_id`;
		const [other] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${f.e.executionId} returning execution_id`;
		const sibling = await assigned(
			{ ...f.e, executionId: other.execution_id },
			agent.agent_id,
		);
		await expect(delivery.review(sibling)).rejects.toThrow(
			"Task access denied",
		);
		await expect(delivery.retrieve(sibling, result)).rejects.toThrow(
			"Task access denied",
		);
		expect(await delivery.retrieve(f.e, result)).toMatchObject({ artifact });
	});
	test("A6 independent work and interruption decisions, unchanged and acknowledged evidence", async () => {
		const f = await fixture();
		expect(await delivery.review(f.e)).toMatchObject({
			preferences: "Only time changes",
			interruptionCost: "In a meeting",
			previous: "revision-one",
			evidence: "revision-two",
		});
		const quiet: Judgment = {
			work: true,
			notify: false,
			reason: "Verify the change first",
		};
		const saved = await f.save(quiet);
		expect(await f.accepted()).toBe(0);
		expect(await delivery.retrieve(f.e, saved)).toEqual({
			artifact,
			judgment: quiet,
		});
		expect(await f.attempt(quiet)).toBe("silent");
		await db`update delivery_policy set previous=evidence where goal=${f.key}`;
		expect(await f.attempt()).toBe("silent");
		await db`update delivery_policy set evidence='third',acknowledged=true where goal=${f.key}`;
		expect(await f.attempt()).toBe("silent");
		await db`update delivery_policy set acknowledged=false where goal=${f.key}`;
		expect(await f.attempt()).toBe("accepted");
		expect(await f.accepted()).toBe(1);
	});

	test("A6 reject an unknown zone before it can invalidate a review", async () => {
		const f = await fixture();
		const review = await delivery.review(f.e);
		await expect(
			db`update delivery_policy set zone='Unknown/Nowhere' where goal=${f.key}`.execute(),
		).rejects.toThrow("time zone");
		expect(await delivery.review(f.e)).toEqual(review);
		expect(await f.attempt()).toBe("accepted");
	});
	test("A6 quiet hours include opening and exclude closing in local time", async () => {
		const [row] = await db`select
 delivery_quiet('America/Bogota','09:00','17:00','2032-01-15 14:00+00') as day_start,
 delivery_quiet('America/Bogota','09:00','17:00','2032-01-15 22:00+00') as day_end,
 delivery_quiet('UTC','22:00','06:00','2032-01-15 22:00+00') as night_start,
 delivery_quiet('UTC','22:00','06:00','2032-01-16 01:00+00') as after_midnight,
 delivery_quiet('UTC','22:00','06:00','2032-01-16 06:00+00') as night_end`;
		expect(row).toEqual({
			day_start: true,
			day_end: false,
			night_start: true,
			after_midnight: true,
			night_end: false,
		});
	});
	test("A6 a future window and a revoked destination block delivery", async () => {
		const f = await fixture();
		await db`update delivery_policy set opens_at=now()+interval '15 minutes' where goal=${f.key}`;
		expect(await f.attempt()).toBe("window");
		const [route] =
			await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','private','test','d') returning link_id`;
		await db`update delivery_policy set opens_at=now(),channel='private',link=${route.link_id} where goal=${f.key}`;
		const saved = await f.save(),
			d = await f.reserve();
		await db`update identity_link set revoked_at=now() where link_id=${route.link_id}`;
		const receipt = await delivery.tool(f.e, f.l, saved).run(artifact, d);
		expect(JSON.parse(receipt.evidence).outcome).toBe("denied");
		await f.recover(d.id);
		expect(await f.accepted()).toBe(0);
	});
	for (const expiry of ["session", "mandate"] as const) {
		test(`A6 expired ${expiry} stops a reserved operation`, async () => {
			const f = await fixture(),
				saved = await f.save(),
				d = await f.reserve();
			try {
				if (expiry === "session")
					await db`update "session" set "expiresAt"=now() where id='session'`;
				else
					await db`update identity_goal set expires_at=now() where goal_id=${f.e.goalId}`;
				await expect(
					delivery.tool(f.e, f.l, saved).run(artifact, d),
				).rejects.toThrow(
					expiry === "session" ? "Credential expired" : "Goal access denied",
				);
				expect(await f.accepted()).toBe(0);
				expect(await f.recover(d.id)).toContain("abandoned");
			} finally {
				if (expiry === "session")
					await db`update "session" set "expiresAt"=now()+interval '1 day' where id='session'`;
			}
		});
	}
	test("A6 window, quiet hours, stale evidence, consent and wrong recipient block delivery", async () => {
		const f = await fixture();
		await db`update delivery_policy set closes_at=now() where goal=${f.key}`;
		const result = await f.save();
		expect(await f.attempt()).toBe("window");
		expect(await new Delivery(db).retrieve(f.e, result)).toMatchObject({
			artifact,
		});
		expect(await delivery.retrieve((await fixture()).e, result)).toBeNull();
		await db`update delivery_policy set closes_at=now()+interval '1 hour',quiet_start='22:00',quiet_end='22:00' where goal=${f.key}`;
		expect(await f.attempt()).toBe("quiet");
		await db`update delivery_policy set quiet_start=null,quiet_end=null,fresh_until=now() where goal=${f.key}`;
		expect(await f.attempt()).toBe("stale");
		await db`update delivery_policy set fresh_until=now()+interval '1 hour',allowed=false where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set allowed=true,link=(select link_id from identity_link where person_id='other') where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		expect(await f.accepted()).toBe(0);
	});

	test("A6 changed evidence at the guard and revocation after work", async () => {
		const f = await fixture();
		const review = await delivery.review(f.e);
		const result = await f.save();
		const d = await f.reserve();
		const receipt = await delivery.tool(f.e, f.l, result).run(artifact, {
			...d,
			guard: async () => {
				await db`update delivery_policy set evidence='third' where goal=${f.key}`;
			},
		});
		expect(receipt.evidence).toContain("stale");
		await f.recover(d.id);
		await expect(
			delivery.save(f.e, f.l, review.revision, artifact, notice),
		).rejects.toThrow("Stale review");
		expect(await f.attempt()).toBe("accepted");
		const next = await f.save();
		const pending = await f.reserve();
		await expect(
			delivery.tool(f.e, f.l, next).run(artifact, {
				...pending,
				guard: async () => {
					await db`update identity_goal set state='revoked' where goal_id=${f.e.goalId}`;
				},
			}),
		).rejects.toThrow("Goal access denied");
		await expect(delivery.retrieve(f.e, next)).rejects.toThrow(
			"Goal access denied",
		);
		expect(await f.recover(pending.id)).toContain("abandoned");
		expect(await f.accepted()).toBe(1);
	});

	test("A7/A15 concurrent acceptance, lost response, pending usage and cross-channel deduplication", async () => {
		const f = await fixture();
		expect(await f.attempt(notice, "reject")).toBe("rejected");
		const result = await f.save();
		const d = await f.reserve();
		const tool = delivery.tool(f.e, f.l, result, "lose-response");
		const calls = await Promise.allSettled(
			Array.from({ length: 5 }, () => tool.run(artifact, d)),
		);
		for (const c of calls) expect(c.status).toBe("rejected");
		expect(await f.accepted()).toBe(1);
		expect(await goals.recover(d.id, async () => null)).toBeNull();
		const [pending] =
			await db`select held::int from billing_usage where operation_id=${d.id}`;
		expect(pending.held).toBe(1);
		expect(await goals.start(f.e, f.l, crypto.randomUUID(), "notify", 1)).toBe(
			false,
		);
		const recovered = await Promise.all([f.recover(d.id), f.recover(d.id)]);
		expect(recovered[0]).toBe(recovered[1]);
		expect(recovered[0]).toContain("accepted");
		expect(recovered[0]).not.toContain(artifact);
		await db`update delivery_policy set channel='second',link=(select link_id from identity_link where channel='second') where goal=${f.key}`;
		expect(await f.attempt()).toBe("duplicate");
		expect(await f.accepted()).toBe(1);
	});

	test("A7 crash before submission seals the operation against late workers", async () => {
		const f = await fixture();
		const result = await f.save();
		const d = await f.reserve();
		expect(await f.recover(d.id)).toContain("abandoned");
		await expect(
			delivery.tool(f.e, f.l, result).run(artifact, d),
		).rejects.toThrow("Operation unavailable");
		expect(await f.accepted()).toBe(0);
		expect(await f.attempt()).toBe("accepted");
	});

	test("A6 a new event after claim invalidates an otherwise current result", async () => {
		const f = await fixture();
		const result = await f.save();
		const d = await f.reserve();
		const receipt = await delivery.tool(f.e, f.l, result).run(artifact, {
			...d,
			guard: async () => {
				expect(await goals.wake(f.e, f.l.task, 1, "updated")).toBe(true);
			},
		});
		expect(receipt.evidence).toContain("stale");
		expect(await f.accepted()).toBe(0);
	});

	test("A6 abort and substitution cannot consume another result or bypass the guard", async () => {
		const f = await fixture();
		const result = await f.save();
		const d = await f.reserve();
		const tool = delivery.tool(f.e, f.l, result);
		await expect(tool.run("different", d)).rejects.toThrow("Result mismatch");
		const controller = new AbortController();
		await expect(
			tool.run(artifact, {
				...d,
				signal: controller.signal,
				guard: async () => controller.abort(Error("Cancelled")),
			}),
		).rejects.toThrow("Cancelled");
		expect(await f.accepted()).toBe(0);
		expect(await f.recover(d.id)).toContain("abandoned");
	});

	test("A22 steering from another channel fences the previous lease and leaves other goals usable", async () => {
		const f = await fixture();
		const result = await f.save();
		const d = await f.reserve();
		const [link] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,link_id)
 select 'owner','space',${f.e.goalId},${f.e.grantRevision},link_id from identity_link where channel='second' returning execution_id`;
		const second = await assigned({ ...f.e, executionId: link.execution_id });
		await goals.steer(second, 1, {
			outcome: "Review itinerary",
			deadline: new Date(Date.now() + 120000),
		});
		await expect(
			delivery.tool(f.e, f.l, result).run(artifact, d),
		).rejects.toThrow("Operation unavailable");
		await goals.steer(f.e, 2, "cancel");
		expect(await goals.inspect(second)).toEqual(await goals.inspect(f.e));
		expect(await f.accepted()).toBe(0);
		expect(await (await fixture()).attempt()).toBe("accepted");
	});

	for (const leased of [false, true])
		test(`A46 an open branch defers a reply without consuming permission, leased=${leased}`, async () => {
			const f = await fixture();
			await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence} where goal=${f.key}`;
			const child = await goals.delegate(
				f.e,
				f.l,
				{
					outcome: "Check",
					stop: "One",
					inputs: {},
					capabilities: ["initiative"],
				},
				1,
			);
			if (leased) {
				expect(await goals.claim(f.e, child, 1, 60000)).not.toBeNull();
				expect(
					await db`select state from commitment_task where id=${child} and lease_end>clock_timestamp()`,
				).toEqual([{ state: "ready" }]);
			}
			const result = await f.save();
			for (const expected of ["stale", "accepted"]) {
				const d = await f.reserve();
				const receipt = await delivery
					.tool(f.e, f.l, result, "accept")
					.run(artifact, d);
				expect(await f.recover(d.id)).toBe(receipt.evidence);
				expect(JSON.parse(receipt.evidence).outcome).toBe(expected);
				if (expected === "stale") await goals.cancelBranch(f.e, f.l, child);
			}
			expect(await f.accepted()).toBe(1);
		});
	test("A46 direct response needs the addressed turn even with initiative disabled", async () => {
		const [peer] =
			await db`insert into agent_identity(person_id,name,responsibility) values('owner','Quiet','Research') returning agent_id`;
		const f = await fixture(peer.agent_id);
		await db`update delivery_policy set proactive_agent=${peer.agent_id} where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=gen_random_uuid() where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set reply_fence=${f.l.fence} where goal=${f.key}`;
		expect(await f.attempt()).toBe("accepted");
		expect(await f.attempt()).toBe("denied");
		expect(await f.accepted()).toBe(1);
	});
	test("A46 secondary replies require explicit address and separate proactive consent", async () => {
		const [peer] =
			await db`insert into agent_identity(person_id,name,responsibility,initiative) values('owner','Scout','Research',true) returning agent_id`;
		const f = await fixture(peer.agent_id);
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set reply_execution=gen_random_uuid() where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence},quiet_start='00:00',quiet_end='00:00' where goal=${f.key}`;
		expect(await f.attempt()).toBe("quiet");
		await db`update delivery_policy set quiet_start=null,quiet_end=null where goal=${f.key}`;
		expect(await f.attempt()).toBe("accepted");
		await db`update delivery_policy set allowed=true,evidence='next' where goal=${f.key}`;
		expect(await f.attempt()).toBe("denied");
		await db`update delivery_policy set proactive_agent=${peer.agent_id} where goal=${f.key}`;
		expect(await f.attempt()).toBe("accepted");
		expect(await f.attempt()).toBe("duplicate");
	});
	for (const role of ["primary", "proactive"] as const)
		test(`A46 incomplete reply binding cannot fall through to proactive delivery, role=${role}`, async () => {
			let agentId: string | undefined;
			if (role === "proactive") {
				const [peer] =
					await db`insert into agent_identity(person_id,name,responsibility,initiative) values('owner','Relay','Research',true) returning agent_id`;
				agentId = peer.agent_id;
			}
			const f = await fixture(agentId);
			if (agentId)
				await db`update delivery_policy set proactive_agent=${agentId} where goal=${f.key}`;
			expect(await f.attempt()).toBe("accepted");
			const cases = [
				{
					name: "missing-fence-matching-execution",
					replyExecution: f.e.executionId,
					replyFence: null,
				},
				{
					name: "missing-fence-other-execution",
					replyExecution: crypto.randomUUID(),
					replyFence: null,
				},
				{
					name: "missing-execution-matching-fence",
					replyExecution: null,
					replyFence: f.l.fence,
				},
				{
					name: "missing-execution-other-fence",
					replyExecution: null,
					replyFence: crypto.randomUUID(),
				},
			];
			const outcomes = [];
			for (const binding of cases) {
				await db`update delivery_policy set evidence=${binding.name},reply_execution=${binding.replyExecution},reply_fence=${binding.replyFence} where goal=${f.key}`;
				outcomes.push({ name: binding.name, outcome: await f.attempt() });
			}
			expect(outcomes).toEqual(
				cases.map(({ name }) => ({ name, outcome: "denied" })),
			);
			expect(await f.accepted()).toBe(1);
			await db`update delivery_policy set evidence='reply',reply_execution=${f.e.executionId},reply_fence=${f.l.fence} where goal=${f.key}`;
			expect(await f.attempt()).toBe("accepted");
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${f.key}`,
			).toEqual([{ allowed: false, reply_execution: null, reply_fence: null }]);
			expect(await f.attempt()).toBe("denied");
			expect(await f.accepted()).toBe(2);
		});

	test("A6/A46 session renewal during roster wait cannot deliver a reply past original expiry", async () => {
		const f = await fixture();
		await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence} where goal=${f.key}`;
		try {
			const [session] =
				await db`update "session" set "expiresAt"=clock_timestamp()+interval '1 second' where id='session' returning "expiresAt"`;
			const [task] =
				await db`select lease_end from commitment_task where id=${f.l.task}`;
			expect(task.lease_end.getTime()).toBeGreaterThan(
				session.expiresAt.getTime(),
			);
			const result = await f.save();
			const d = await f.reserve();
			const receipt = await duringRosterWait(
				f.e.personId,
				() => delivery.tool(f.e, f.l, result).run(artifact, d),
				async (tx) => {
					const [active] =
						await tx`select clock_timestamp()<${session.expiresAt} as ok`;
					expect(active.ok).toBe(true);
					await tx`select pg_sleep_until(${new Date(session.expiresAt.getTime() + 25)})`;
					await tx`update "session" set "expiresAt"=clock_timestamp()+interval '1 day' where id='session'`;
				},
			);
			expect(await f.recover(d.id)).toBe(receipt.evidence);
			expect(JSON.parse(receipt.evidence).outcome).toBe("stale");
			expect(await f.accepted()).toBe(0);
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${f.key}`,
			).toEqual([
				{
					allowed: true,
					reply_execution: f.e.executionId,
					reply_fence: f.l.fence,
				},
			]);
			expect(await f.attempt()).toBe("accepted");
			expect(await f.accepted()).toBe(1);
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${f.key}`,
			).toEqual([{ allowed: false, reply_execution: null, reply_fence: null }]);
		} finally {
			await db`update "session" set "expiresAt"=now()+interval '1 day' where id='session'`;
		}
	});

	for (const foreign of [false, true]) {
		test(`A46 direct delivery rejects a substituted source, foreign goal=${foreign}`, async () => {
			const f = await fixture();
			await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence} where goal=${f.key}`;
			const source = foreign
				? await fileSource((await fixture()).e, "session")
				: f.e;
			const result = await f.save();
			const d = await f.reserve();
			const receipt = await delivery
				.tool(f.e, f.l, result)
				.run(artifact, { ...d, deliverySource: source });
			expect(await f.recover(d.id)).toBe(receipt.evidence);
			expect(JSON.parse(receipt.evidence).outcome).toBe("denied");
			expect(await f.accepted()).toBe(0);
			expect(await f.attempt()).toBe("accepted");
			expect(await f.accepted()).toBe(1);
		});
	}

	test("A6/A46 shortened source session during roster wait cannot deliver a reply", async () => {
		const f = await fixture();
		await db`update delivery_policy set reply_execution=${f.e.executionId},reply_fence=${f.l.fence} where goal=${f.key}`;
		const sourceSession = `source-${crypto.randomUUID()}`;
		try {
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${sourceSession},clock_timestamp()+interval '1 day',${sourceSession},now(),${f.e.personId})`;
			const source = await fileSource(f.e, sourceSession);
			expect(source.executionId).not.toBe(f.e.executionId);
			expect(source.sourceId).toBe("files");
			expect(source.agentId).toBe(f.e.agentId);
			expect(source.agentRevision).toBe(f.e.agentRevision);
			const result = await f.save();
			const d = await f.reserve();
			const dispatch = { ...d, deliverySource: source };
			const receipt = await duringRosterWait(
				f.e.personId,
				() => delivery.tool(f.e, f.l, result).run(artifact, dispatch),
				async (tx) => {
					await tx`update "session" set "expiresAt"=clock_timestamp() where id=${sourceSession}`;
				},
			);
			expect(receipt.deferred).toBe(true);
			expect((await delivery.lookup(d.id))?.result).toEqual({
				evidence: receipt.evidence,
				deferred: true,
			});
			expect(await f.recover(d.id)).toBe(receipt.evidence);
			expect(JSON.parse(receipt.evidence).outcome).toBe("stale");
			expect(await f.accepted()).toBe(0);
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${f.key}`,
			).toEqual([
				{
					allowed: true,
					reply_execution: f.e.executionId,
					reply_fence: f.l.fence,
				},
			]);
			await db`update "session" set "expiresAt"=clock_timestamp()+interval '1 day' where id=${sourceSession}`;
			const retryResult = await f.save();
			const retry = await f.reserve();
			const retryDispatch = { ...retry, deliverySource: source };
			const retryReceipt = await delivery
				.tool(f.e, f.l, retryResult)
				.run(artifact, retryDispatch);
			expect(await f.recover(retry.id)).toBe(retryReceipt.evidence);
			expect(JSON.parse(retryReceipt.evidence).outcome).toBe("accepted");
			expect(await f.accepted()).toBe(1);
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${f.key}`,
			).toEqual([{ allowed: false, reply_execution: null, reply_fence: null }]);
		} finally {
			await db`delete from "session" where id=${sourceSession}`;
		}
	});
});
