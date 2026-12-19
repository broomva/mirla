import { describe, expect, test } from "bun:test";
import { Goals } from "../../packages/commitments/goals";
import { pinFinding } from "../../packages/memory/records";
import { type FindingFixture, withFindings } from "./finding-fixture";
import { subscribeFinding } from "./findings";
import {
	admitPeerDecision,
	type PeerDecision,
	settlePeerDecision,
} from "./peer-decision";

const CONSTRAINT = "East gate only";

async function setup({
	db,
	root,
	peer,
	task,
	version,
	publish,
}: FindingFixture) {
	await db.file(`${import.meta.dir}/migrations/021_peer_decision.sql`);
	const initial = await publish("venue", "Juniper");
	await subscribeFinding(
		db,
		root,
		task,
		initial.revision,
		"report",
		new Date(Date.now() + 220000),
	);
	const change = await publish("venue", "Cedar", initial);
	const constraint = await publish("entrance", CONSTRAINT);
	const [{ id: cause }] =
		await db`select id from agent_finding_event where revision=${change.revision}`;
	const goals = new Goals(db);
	expect(await goals.wake(root, task, 1, "peer/start")).toBe(true);
	const claimed = await goals.claim(root, task, 1, 20000);
	if (!claimed) throw Error("Missing claim");
	const operation = crypto.randomUUID();
	expect(
		await goals.start(root, claimed.lease, operation, "records.ask", 1),
	).toBe(true);
	const decision: PeerDecision = {
		root,
		peer,
		lease: claimed.lease,
		operation,
		cause,
		base: version,
		revision: constraint.revision,
		current: (tx) => pinFinding(tx, root, change.revision),
		accepts: (finding) =>
			finding.recordId === constraint.recordId &&
			finding.subject === "entrance" &&
			finding.assertion === CONSTRAINT,
	};
	return { cause, claimed, constraint, decision, operation };
}

async function expectNoAdmission(db: FindingFixture["db"]) {
	expect(await db`select from agent_finding_turn`).toHaveLength(0);
	expect(await db`select from agent_peer_question`).toHaveLength(0);
	expect(await db`select from worker_peer_decision`).toHaveLength(0);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"durable peer decision admission",
	() => {
		test("requires a live lease even with a future request deadline", async () => {
			await withFindings(
				async (team) => {
					const { db, task } = team;
					const { decision } = await setup(team);
					await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
					const admitted = await db.begin((tx) =>
						admitPeerDecision(tx, decision, new Date(Date.now() + 90000)),
					);
					expect(admitted).toBe(false);
					await expectNoAdmission(db);
				},
				{ questions: true },
			);
		});

		test("refuses an already expired deadline with no persisted row", async () => {
			await withFindings(
				async (team) => {
					const { db } = team;
					const { decision } = await setup(team);
					const admitted = await db.begin((tx) =>
						admitPeerDecision(tx, decision, new Date(Date.now() - 5000)),
					);
					expect(admitted).toBe(false);
					await expectNoAdmission(db);
				},
				{ questions: true },
			);
		});

		for (const bound of ["goal", "disclosure", "request"] as const) {
			test(`bounds persisted deadline by ${bound} when longer than live lease`, async () => {
				await withFindings(
					async (team) => {
						const { db, root, peer, task, version } = team;
						const { cause, claimed, constraint, decision, operation } =
							await setup(team);
						const now = Date.now();
						const requestDeadline = new Date(
							now + (bound === "request" ? 90000 : 120000),
						);
						let expected = requestDeadline;
						if (bound === "goal") {
							expected = new Date(now + 60000);
							await db`update commitment_goal set deadline=${expected}
 where person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}`;
						}
						if (bound === "disclosure") {
							expected = new Date(now + 75000);
							await db`update memory_disclosure set expires_at=${expected} where grant_id=${constraint.revision}`;
						}
						expect(
							await db.begin((tx) =>
								admitPeerDecision(tx, decision, requestDeadline),
							),
						).toBe(true);

						const [question] =
							await db`select id,operation_id,task,cause,requester,responder,revision,deadline,remaining,result from agent_peer_question`;
						const [journal] =
							await db`select question,deadline,task,maximum,available,operation,revision from worker_peer_decision`;
						const [turn] =
							await db`select task,mandate,event,operation_id,fence,base,outcome from agent_finding_turn`;

						expect(question).toMatchObject({
							operation_id: operation,
							task,
							cause,
							requester: root.agentId,
							responder: peer.agentId,
							revision: constraint.revision,
							result: null,
						});
						expect(Number(question.remaining)).toBe(50);
						expect(new Date(question.deadline).getTime()).toBe(
							expected.getTime(),
						);
						expect(new Date(question.deadline).getTime()).toBeGreaterThan(
							claimed.leaseEndsAt.getTime(),
						);
						if (bound !== "request") {
							expect(new Date(question.deadline).getTime()).toBeLessThan(
								requestDeadline.getTime(),
							);
						}
						expect(journal).toMatchObject({
							question: question.id,
							task: null,
							maximum: null,
							available: null,
							operation: null,
							revision: null,
						});
						expect(new Date(journal.deadline).getTime()).toBe(
							expected.getTime(),
						);
						expect(turn).toMatchObject({
							task,
							mandate: 1,
							event: cause,
							operation_id: operation,
							fence: claimed.lease.fence,
							base: version,
							outcome: null,
						});
					},
					{ questions: true },
				);
			});
		}

		test("returns false on duplicate admission without adding a question or resetting deadline", async () => {
			await withFindings(
				async (team) => {
					const { db } = team;
					const { decision } = await setup(team);
					const firstDeadline = new Date(Date.now() + 90000);
					const retryDeadline = new Date(Date.now() + 180000);

					expect(
						await db.begin((tx) =>
							admitPeerDecision(tx, decision, firstDeadline),
						),
					).toBe(true);
					expect(
						await db.begin((tx) =>
							admitPeerDecision(tx, decision, retryDeadline),
						),
					).toBe(false);

					const turns = await db`select operation_id from agent_finding_turn`;
					const questions =
						await db`select id,deadline from agent_peer_question`;
					const journals =
						await db`select question,deadline,task,maximum,available,operation,revision from worker_peer_decision`;

					expect(turns).toHaveLength(1);
					expect(questions).toHaveLength(1);
					expect(journals).toHaveLength(1);
					expect(new Date(questions[0].deadline).getTime()).toBe(
						firstDeadline.getTime(),
					);
					expect(journals[0]).toMatchObject({
						question: questions[0].id,
						task: null,
						maximum: null,
						available: null,
						operation: null,
						revision: null,
					});
					expect(new Date(journals[0].deadline).getTime()).toBe(
						firstDeadline.getTime(),
					);
				},
				{ questions: true },
			);
		});
	},
);

for (const failure of ["withdraw", "expire", "busy"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`peer allocation guard: ${failure}`,
		async () => {
			await withFindings(
				async (team) => {
					const { db, task } = team;
					const { decision, operation, constraint } = await setup(team);
					expect(
						await db.begin((tx) =>
							admitPeerDecision(tx, decision, new Date(Date.now() + 60000)),
						),
					).toBe(true);
					await new Goals(db).recover(
						operation,
						async () => ({
							actual: 0,
							evidence: JSON.stringify({
								evidence: JSON.stringify({ asked: operation }),
							}),
						}),
						task,
					);
					if (failure === "busy") {
						await db.begin(async (tx) => {
							await tx`select pg_advisory_xact_lock(hashtextextended(${team.peer.agentId},0))`;
							await settlePeerDecision(db, decision, () => {
								throw Error("Unexpected allocation while busy");
							});
						});
						const [row] =
							await db`select result from agent_peer_question where operation_id=${operation}`;
						expect(row.result).toBeNull();
					}
					if (failure !== "expire")
						expect(await team.withdraw(constraint.revision)).toBe(true);
					else
						await db`update agent_peer_question set deadline=clock_timestamp() where operation_id=${operation}`;
					for (let i = 0; i < 2; i++)
						await settlePeerDecision(db, decision, () => {
							throw Error("Unexpected peer allocation");
						});
					const [q] =
						await db`select q.result,t.outcome,j.maximum,j.task,j.operation from agent_peer_question q join agent_finding_turn t using(operation_id) join worker_peer_decision j on j.question=q.id where q.operation_id=${operation}`;
					expect(q).toEqual({
						result: "gap",
						outcome: "stale",
						maximum: null,
						task: null,
						operation: null,
					});
					expect(
						await db`select from commitment_task where parent=${task}`,
					).toHaveLength(0);
					expect(
						await db`select from worker_receipt where operation_id=${operation}`,
					).toHaveLength(0);
				},
				{ questions: true },
			);
		},
	);
}
