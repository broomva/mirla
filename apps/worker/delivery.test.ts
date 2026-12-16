import { describe, expect, test } from "bun:test";
import { Billing } from "../../packages/billing";
import { Goals, type Lease } from "../../packages/commitments/goals";
import { pin } from "../../packages/commitments/goals/authority";
import { Delivery, type Judgment } from "../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import { scripted, syntheticTeam, wait } from "./handoff";
import { createWorker, type Host } from "./index";

const signal = new AbortController().signal;
const artifact = "Review the revised itinerary";
const notice: Judgment = {
	work: false,
	notify: true,
	reason: "The owner requested time changes",
	changed: "Earlier departure",
	whyNow: "Booking closes today",
	nextDecision: "Accept the change?",
};

async function exercise(shortenFileSession: boolean) {
	let answered = false;
	const model = scripted(() => {
		if (answered) return wait;
		answered = true;
		return { kind: "answer", text: artifact };
	});
	await syntheticTeam(model, async ({ db, root, host }) => {
		await db`update identity_person set notify=true where person_id='owner'`;
		await db`update identity_workspace set notify=true where workspace_id='space'`;
		const goal = crypto.randomUUID();
		const fileSession = `files-${crypto.randomUUID()}`;
		await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId")
 values(${fileSession},clock_timestamp()+interval '1 day',${fileSession},now(),'owner')`;
		await db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
 values('owner','space',${goal},true,true,true,clock_timestamp()+interval '1 day')`;
		await db`insert into identity_source(person_id,workspace_id,goal_id,source_id)
 values('owner','space',${goal},'files')`;
		const [directRow, fileRow]: Execution[] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,case when n=2 then s.source_id end,
 concat_ws('/',a.revision,case when n=2 then s.revision end),
 case when n=1 then 'session' else ${fileSession} end
 from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 cross join generate_series(1,2) n
 where a.goal_id=${goal} and s.source_id='files' order by n
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",
 goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
		async function assign(e: Execution): Promise<Execution> {
			const [a] =
				await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${e.executionId},person_id,agent_id,revision from agent_identity
 where person_id='owner' and agent_id=${root.agentId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
			if (!a) throw Error("Missing agent assignment");
			return { ...e, ...a };
		}
		const direct = await assign(directRow);
		const files = await assign(fileRow);
		expect(files.executionId).not.toBe(direct.executionId);
		expect(direct.sourceId).toBeNull();
		expect(files.sourceId).toBe("files");
		expect(files.agentId).toBe(direct.agentId);
		expect(files.agentRevision).toBe(direct.agentRevision);
		expect(
			await db`select execution_id as "executionId",session_id as "sessionId"
 from identity_execution where execution_id in (${direct.executionId},${files.executionId})
 order by source_id nulls first`,
		).toEqual([
			{ executionId: direct.executionId, sessionId: "session" },
			{ executionId: files.executionId, sessionId: fileSession },
		]);

		const goals = new Goals(db);
		const task = await goals.create(
			direct,
			{
				outcome: "Review itinerary",
				success: "Updated",
				stop: "Confirmed",
				audience: "owner",
				inputs: {},
				capabilities: ["compute", "notify", "initiative"],
			},
			new Date(Date.now() + 300000),
			"tokens",
			50,
		);
		await db`insert into identity_link(person_id,channel,subject,proof_id)
 values('owner','chat','owner-chat',${crypto.randomUUID()})`;
		const [policy] =
			await db`insert into delivery_policy(goal,evidence,previous,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
 select g.id,'revision-two','revision-one','Only time changes','In a meeting',true,l.link_id,l.channel,
 now()-interval '2 hours',now()+interval '1 hour',now()+interval '1 hour','America/Bogota'
 from commitment_goal g cross join identity_link l
 where g.goal_id=${goal} and l.person_id='owner' and l.channel='chat'
 returning goal`;
		const goalKey = policy.goal as string;
		const delivery = new Delivery(db);
		let lease: Lease | undefined;
		let guarded = false;

		const workerHost: Host = {
			...host,
			targets: undefined,
			start(turn) {
				lease = turn.claim.lease;
				return {
					model,
					profile: model.profile,
					tools: new Map(),
					policy: async () => "allow",
					lookup: (id) => delivery.lookup(id),
					identity: {
						async recheck(scope) {
							try {
								const a = await db.begin((tx) =>
									pin(tx, scope, scope.sourceId === null),
								);
								return {
									...a,
									work: true,
									paused: false,
									state: "active",
									role: "owner",
									expiresAt: a.mandateExpiresAt,
								};
							} catch (error) {
								if (error instanceof ExecutionDenied) return null;
								throw error;
							}
						},
					},
					delivery: {
						maximum: 1,
						async run(text, dispatch) {
							await db`update delivery_policy set reply_execution=${turn.execution.executionId},reply_fence=${turn.claim.lease.fence} where goal=${goalKey}`;
							const review = await delivery.review(turn.execution);
							const saved = await delivery.save(
								turn.execution,
								turn.claim.lease,
								review.revision,
								text,
								notice,
							);
							const tool = delivery.tool(
								turn.execution,
								turn.claim.lease,
								saved,
							);
							if (!shortenFileSession) return tool.run(text, dispatch);
							return tool.run(text, {
								...dispatch,
								async guard(scope) {
									await dispatch.guard(scope);
									guarded = true;
									await db`update "session" set "expiresAt"=clock_timestamp() where id=${fileSession} and "userId"='owner'`;
								},
							});
						},
					},
				};
			},
		};

		const outcome = await createWorker(workerHost, direct, files).dispatch(
			signal,
			"request",
		);
		expect(answered).toBe(true);
		if (!lease) throw Error("Missing worker lease");

		const receipts =
			await db`select operation_id as "operationId",outcome from delivery_receipt where goal=${goalKey}`;
		expect(receipts).toHaveLength(1);
		const [{ state }] =
			await db`select state from commitment_task where id=${task}`;
		const billing = await new Billing(db).inspect(direct);
		expect(billing.receipts.every((r) => r.held === 0)).toBe(true);
		expect(
			billing.receipts.some(
				(r) => r.state === "started" || r.state === "pending",
			),
		).toBe(false);

		if (shortenFileSession) {
			expect(guarded).toBe(true);
			expect(outcome.status).toBe("waiting");
			expect(state).toBe("waiting");
			expect(receipts[0].outcome).toBe("stale");
			expect((await delivery.lookup(receipts[0].operationId))?.result).toEqual({
				evidence: JSON.stringify({
					operation: receipts[0].operationId,
					outcome: "stale",
				}),
				deferred: true,
			});
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${goalKey}`,
			).toEqual([
				{
					allowed: true,
					reply_execution: direct.executionId,
					reply_fence: lease.fence,
				},
			]);
			expect(
				await db`select id,("expiresAt">clock_timestamp()) as live from "session"
 where id in ('session',${fileSession}) order by id='session' desc`,
			).toEqual([
				{ id: "session", live: true },
				{ id: fileSession, live: false },
			]);
		} else {
			expect(outcome.status).toBe("complete");
			expect(state).toBe("complete");
			expect(receipts[0].outcome).toBe("accepted");
			expect(
				await db`select allowed,reply_execution,reply_fence from delivery_policy where goal=${goalKey}`,
			).toEqual([{ allowed: false, reply_execution: null, reply_fence: null }]);
		}
	});
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"PA-02/16 source-bound worker delivery forwarding",
	() => {
		test("A6/A46 shortening only the file session after guard yields a stale receipt with preserved reply, no holds and waiting worker", async () => {
			await exercise(true);
		});

		test("A6/A46 valid direct and file sessions accept delivery through the source-bound worker", async () => {
			await exercise(false);
		});
	},
);
