import { describe, expect, test } from "bun:test";
import type { Execution } from "@mirla/identity";
import { type FindingFixture, withFindings } from "./finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	type PeerRoute,
	subscribeFinding,
} from "./findings";

const CONSTRAINT = "Room closes at 14:00";
const WITHHELD = "Withheld report";

async function setup({ db, root, task, publish }: FindingFixture) {
	const original = await publish("venue", "Juniper at 11:30");
	await subscribeFinding(
		db,
		root,
		task,
		original.revision,
		"report",
		new Date(Date.now() + 120000),
	);
	const change = await publish("venue", "Cedar at 14:15", original);
	const constraint = await publish("constraint", CONSTRAINT);
	const [row] =
		await db`select id from agent_finding_event where revision=${change.revision}`;
	const event = row.id as string;
	async function ledger() {
		const [usage] =
			await db`select count(*)::int calls,coalesce(sum(held),0)::int held,coalesce(sum(spent),0)::int spent from billing_usage`;
		return usage;
	}
	return { constraint, event, ledger };
}

async function crossScopePeer(
	db: FindingFixture["db"],
	peer: Execution,
): Promise<Execution> {
	const otherGoal = `other-${crypto.randomUUID()}`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at)
 values(${peer.personId},${peer.workspaceId},${otherGoal},true,true,clock_timestamp()+interval '1 day')`;
	const [e] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority
 where person_id=${peer.personId} and workspace_id=${peer.workspaceId} and goal_id=${otherGoal}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",
 goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const [a] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${e.executionId},person_id,agent_id,revision from agent_identity
 where person_id=${peer.personId} and agent_id=${peer.agentId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
	return { ...a, ...e };
}

async function unapprovedRevision(
	db: FindingFixture["db"],
	approvedRevision: string,
) {
	const [row] =
		await db`insert into memory_record(person_id,workspace_id,goal_id,execution_id,collection,session_id,original,subject,assertion,expires_at,agent_id)
 select m.person_id,m.workspace_id,m.goal_id,m.execution_id,m.collection,m.session_id,m.original,'secret','Unapproved peer note',m.expires_at,m.agent_id
 from memory_disclosure d join memory_record m on m.revision=d.summary
 where d.grant_id=${approvedRevision}
 returning revision`;
	return row.revision as string;
}

async function expectWithheld(db: FindingFixture["db"], version: string) {
	const artifacts =
		await db`select version,artifact,current from commitment_artifact`;
	expect([...artifacts]).toEqual([
		{ version, artifact: "Synthetic citation", current: true },
	]);
	expect(await db`select from delivery_receipt`).toHaveLength(0);
	expect(await db`select from delivery_result`).toHaveLength(0);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC5 peer question denials",
	() => {
		for (const kind of [
			"self",
			"cross-scope",
			"unapproved revision",
			"expired route",
			"same subject",
			"malformed",
			"decline",
			"conflict",
			"silence",
			"withdraw during respond",
			"withdraw before decision",
		] as const) {
			test(kind, async () => {
				await withFindings(
					async (team) => {
						const { db, root, peer, task, version, withdraw } = team;
						const { constraint, event, ledger } = await setup(team);
						const invalid = [
							"self",
							"cross-scope",
							"unapproved revision",
							"expired route",
							"same subject",
							"malformed",
						].includes(kind);
						let calls = 0;
						const requests: Parameters<PeerRoute["respond"]>[0][] = [];
						const route: PeerRoute = {
							peer:
								kind === "self"
									? root
									: kind === "cross-scope"
										? await crossScopePeer(db, peer)
										: peer,
							revision:
								kind === "unapproved revision"
									? await unapprovedRevision(db, constraint.revision)
									: constraint.revision,
							deadline: new Date(
								Date.now() + (kind === "expired route" ? -60000 : 60000),
							),
							async respond(q) {
								requests.push(q);
								if (
									kind === "withdraw during respond" &&
									!(await withdraw(constraint.revision))
								)
									return "decline";
								if (kind === "decline" || kind === "conflict") return kind;
								return kind === "silence" ? null : "answer";
							},
						};
						if (kind === "same subject")
							route.revision = (
								await team.publish("venue", "Cedar at 14:15")
							).revision;
						const model: FindingModel = {
							maximum: 2,
							async decide(_, __, ask) {
								calls++;
								if (!ask) throw Error("Missing route");
								const reply =
									kind === "malformed"
										? await Reflect.apply(ask, undefined, [{}])
										: await ask();
								if (kind === "withdraw before decision") {
									expect(reply).toEqual({
										subject: "constraint",
										assertion: CONSTRAINT,
										revision: constraint.revision,
									});
									expect(await withdraw(constraint.revision)).toBe(true);
								} else expect(reply).toBeNull();
								return {
									actual: 1,
									decision: { kind: "publish", artifact: WITHHELD },
								};
							},
						};
						for (const expected of ["stale", "idle"]) {
							expect(
								await dispatchFinding(
									db,
									root,
									task,
									event,
									model,
									60000,
									route,
								),
							).toBe(expected);
							expect(calls).toBe(1);
							expect(requests).toHaveLength(invalid ? 0 : 1);
							const rows =
								await db`select id,cause,revision,result from agent_peer_question`;
							expect(rows).toHaveLength(requests.length);
							if (!invalid) {
								expect(requests[0]).toEqual({
									id: rows[0].id,
									cause: event,
									revision: constraint.revision,
								});
								expect(rows[0].result).toBe(
									kind === "withdraw before decision" ? "answer" : "gap",
								);
							}
							if (kind === "withdraw during respond")
								expect(
									await db`select from memory_disclosure where grant_id=${constraint.revision} and withdrawn_at is not null`,
								).toHaveLength(1);
							expect(await ledger()).toEqual({ calls: 1, held: 0, spent: 1 });
							await expectWithheld(db, version);
						}
					},
					{ questions: true },
				);
			});
		}
	},
);
