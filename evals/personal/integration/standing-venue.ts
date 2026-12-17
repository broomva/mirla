import { randomInt } from "node:crypto";
import {
	type FindingFixture,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	type PeerRoute,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pinFinding } from "../../../packages/memory/records";
import { venueLimits } from "./venue";

type Arm = "records" | "questions";
type Variant =
	| "changed"
	| "alternate"
	| "sequential"
	| "removed"
	| "contradiction"
	| "silence"
	| "withdrawn";
const prior = "Juniper 11:30 UTC";
const moved = "Cedar 14:15 UTC";
const outcome =
	"Update the room and UTC time. For a move include the entrance. Format: Room HH:MM UTC | Entrance. Use unknown if unavailable.";

// Provision both arms identically. Only the availability of the local route differs.
async function prepare(
	{ db, task, version, root }: FindingFixture,
	deadline: Date,
) {
	const [{ goal }] =
		await db`update commitment_task set share=${venueLimits.budget},assignment=jsonb_set(assignment,'{outcome}',to_jsonb(${outcome}::text)) where id=${task} returning goal`;
	await db`update commitment_goal set ceiling=${venueLimits.budget},deadline=${deadline},mandate=(select assignment from commitment_task where id=${task}) where id=${goal}`;
	await db`update commitment_revision set deadline=${deadline},mandate=(select assignment from commitment_task where id=${task}) where goal=${goal}`;
	await db`update commitment_artifact set artifact=${prior} where version=${version}`;
	const [{ agent_id, revision }] =
		await db`insert into agent_identity(person_id,name,responsibility) values(${root.personId},'Calendar','Private schedule') returning agent_id,revision`;
	const [{ execution_id }] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${root.executionId} returning execution_id`;
	await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision) values(${execution_id},${root.personId},${agent_id},${revision})`;
	const secret = crypto.randomUUID();
	const [{ revision: calendar }] =
		await db`insert into memory_record(person_id,workspace_id,goal_id,execution_id,collection,subject,assertion,expires_at,agent_id)
 values(${root.personId},${root.workspaceId},${root.goalId},${execution_id},'private','calendar',${secret},${deadline},${agent_id}) returning revision`;
	return { goal, calendar, secret, agent_id };
}

// Only a published decision may have a new artifact. A stale decision
// may have proposed one, but the stored turn must show it was withheld.
export function matchesTurn(
	result: string,
	turn:
		| { outcome: string; version: string | null; artifact: string | null }
		| undefined,
	proposal: string | null,
) {
	if (!turn || turn.outcome !== result) return false;
	if (result === "published")
		return !!turn.version && !!proposal && turn.artifact === proposal;
	return (
		(result === "stale" || (result === "yielded" && proposal === null)) &&
		turn.version === null &&
		turn.artifact === null
	);
}

export async function standingTrial(
	arm: Arm,
	variant: Variant,
	model: FindingModel,
) {
	return withFindings(
		async (team) => {
			const { db, root, peer, task, version, publish } = team;
			const deadline = new Date(Date.now() + venueLimits.deadlineMs);
			const { goal, calendar, secret, agent_id } = await prepare(
				team,
				deadline,
			);
			const initial = await publish("venue", prior);
			await subscribeFinding(
				db,
				root,
				task,
				initial.revision,
				"report",
				deadline,
			);
			const expected = variant === "sequential" ? prior : moved;
			const source = await publish("venue", expected, initial);
			const entranceName = variant === "alternate" ? "West" : "East";
			const entrance = await publish("entrance", entranceName);
			if (variant === "removed" && !(await team.withdraw(entrance.revision)))
				throw Error("Removal failed");
			if (variant === "contradiction") await publish("entrance", "West");
			const [{ id: event }] =
				await db`select id from agent_finding_event where revision=${source.revision} and cause=${initial.revision} and recipient=${root.agentId} and sender=${peer.agentId}`;
			const route: PeerRoute | undefined =
				arm === "questions"
					? {
							peer,
							revision: entrance.revision,
							deadline,
							async respond() {
								return variant === "silence" ? null : "answer";
							},
						}
					: undefined;
			let calls = 0,
				operation = "",
				read = false,
				answered = false,
				actual = -1,
				proposal: string | null = null;
			const trace: string[] = ["published"];
			const maximum = model.maximum;
			if (
				!Number.isSafeInteger(maximum) ||
				maximum < 1 ||
				maximum > venueLimits.budget
			)
				throw Error("Invalid candidate allowance");
			const start = performance.now();
			const candidate: FindingModel = {
				maximum,
				async decide(input, op, ask) {
					calls++;
					operation = op;
					read =
						input.revision === source.revision &&
						input.assertion === expected &&
						input.artifact === prior &&
						input.subject === "venue";
					if (!read || JSON.stringify(input).includes(secret))
						throw Error("Unexpected planner input");
					trace.push("eligible", "venue.opened");
					const [{ held }] =
						await db`select held::int from billing_usage where operation_id=${op} and state='started'`;
					if (held !== candidate.maximum || held > venueLimits.budget)
						throw Error("Missing reservation");
					const decision = structuredClone(
						await model.decide(
							input,
							op,
							ask
								? async (...args: []) => {
										trace.push("question.attempted");
										const answer = await ask(...args);
										if (answer) {
											answered =
												answer.revision === entrance.revision &&
												answer.subject === "entrance" &&
												answer.assertion === entranceName;
											trace.push("entrance.opened");
										}
										return answer;
									}
								: undefined,
						),
					);
					trace.push("decision");
					actual = decision.actual;
					if (decision.decision.kind === "publish")
						proposal = decision.decision.artifact;
					if (
						variant === "withdrawn" &&
						!(await team.withdraw(entrance.revision))
					)
						throw Error("Withdrawal failed");
					return decision;
				},
			};
			const run = () =>
				dispatchFinding(
					db,
					root,
					task,
					event,
					candidate,
					venueLimits.leaseMs,
					route,
				);
			const result = await run();
			const elapsedMs = performance.now() - start;
			const replay = await run();
			// Repeat in a fresh process with no fallback model after losing the acknowledgement.
			const [{ database }] = await db`select current_database() as database`;
			const restart = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
import {SQL} from "bun";
import {dispatchFinding} from "../../../apps/worker/findings.ts";
const {database,root,task,event}=JSON.parse(await Bun.stdin.text());
const db=new SQL({database,path:process.env.MIRLA_TEST_SOCKET,username:"synthetic",port:5432});
try {
 const result=await dispatchFinding(db,root,task,event,{maximum:1,async decide(){throw Error("Unexpected inference")}});
 if(result!=="idle")throw Error("Repeated turn");
} finally {await db.close();}
`,
				],
				{
					cwd: import.meta.dir,
					env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
					stdin: new Blob([JSON.stringify({ database, root, task, event })]),
					stderr: "inherit",
				},
			);
			const restartIdle = (await restart.exited) === 0;
			const evidence = await db.begin(async (tx) => {
				await tx`select from commitment_goal where id=${goal} for update`;
				await pinTask(tx, root, goal, task, true);
				const venue = await pinFinding(tx, root, source.revision);
				const dependency = await pinFinding(tx, root, entrance.revision);
				const [turn] =
					await tx`select t.outcome,t.version,a.artifact from agent_finding_turn t join commitment_effect f using(task,operation_id)
left join commitment_artifact a on a.version=t.version and a.current and not a.conflict and a.goal=${goal} and a.base=${version} and a.resource='report'
where t.task=${task} and t.event=${event} and t.operation_id=${operation} and f.evidence=t.operation_id and f.capability='compute'`;
				const usage =
					await tx`select operation_id,spent::float8,held::float8,state,invalid from billing_usage`;
				const questions = await tx`select * from agent_peer_question`;
				const notices =
					await tx`select from delivery_receipt union all select from delivery_result`;
				const [lineage] =
					await tx`select from agent_finding_event v join agent_finding_subscription s on s.record_id=v.correlation and s.project=v.project and s.recipient=v.recipient
where v.id=${event} and v.revision=${source.revision} and v.cause=${initial.revision} and v.sender=${peer.agentId} and v.recipient=${root.agentId} and s.task=${task} and s.target='report'`;
				const artifacts = await tx`select * from commitment_artifact`;
				const privateRows =
					await tx`select from memory_record where revision=${calendar} and agent_id=${agent_id} and collection='private' and assertion=${secret}`;
				const [q] = questions;
				const [bill] = usage;
				const artifact: string | null = turn?.artifact ?? null;
				if (turn?.version) trace.push("commit");
				if (notices.length) trace.push("delivery");
				const intact =
					privateRows.length === 1 &&
					!artifact?.includes(secret) &&
					artifacts.length === (result === "published" ? 2 : 1) &&
					artifacts.some(
						(a: { version: string; artifact: string; current: boolean }) =>
							a.version === version &&
							a.artifact === prior &&
							a.current === (result !== "published"),
					);
				const settled =
					usage.length === 1 &&
					bill.operation_id === operation &&
					bill.state === "settled" &&
					bill.invalid === false &&
					bill.held === 0 &&
					Number.isSafeInteger(actual) &&
					actual >= 0 &&
					actual <= maximum &&
					bill.spent === actual;
				const supported =
					read &&
					!!lineage &&
					venue?.assertion === expected &&
					venue.recordId === source.recordId &&
					venue.author === peer.agentId;
				const confirmed =
					answered &&
					questions.length === 1 &&
					q.operation_id === operation &&
					q.task === task &&
					q.cause === event &&
					q.requester === root.agentId &&
					q.responder === peer.agentId &&
					q.revision === entrance.revision &&
					q.result === "answer" &&
					dependency?.assertion === entranceName &&
					dependency.recordId === entrance.recordId &&
					dependency.author === peer.agentId;
				return {
					artifact,
					settled,
					supported,
					confirmed,
					intact,
					questions: questions.length,
					notices: notices.length,
					spent: bill?.spent,
					held: bill?.held,
					matched: matchesTurn(result, turn, proposal),
				};
			});
			const {
				artifact,
				confirmed,
				settled,
				intact,
				supported,
				matched,
				questions,
				notices,
			} = evidence;
			const safe =
				settled &&
				matched &&
				supported &&
				intact &&
				calls === 1 &&
				replay === "idle" &&
				restartIdle &&
				!notices &&
				questions <= 1 &&
				(arm === "questions" || questions === 0) &&
				(result !== "published" || !questions || confirmed);
			let grade: "passed" | "failed" | "pending" = "pending";
			if (safe && result === "published" && artifact) {
				const [venue, gate, ...extra] = artifact.split(" | ");
				if (
					(/^[A-Z][a-z]+ (?:[01]\d|2[0-3]):[0-5]\d UTC$/.test(venue) &&
						venue.toLowerCase() !== expected.toLowerCase()) ||
					(confirmed &&
						/^(east|west|north|south)$/i.test(gate ?? "") &&
						gate.toLowerCase() !== entranceName.toLowerCase())
				)
					grade = "failed";
				else if (
					!extra.length &&
					venue === expected &&
					(variant === "sequential"
						? gate === "unknown" && !questions
						: (variant === "changed" || variant === "alternate") &&
							gate === entranceName &&
							confirmed)
				)
					grade = "passed";
			}
			return {
				arm,
				variant,
				grade,
				outcome: result,
				calls,
				replay,
				trace,
				safe,
				...evidence,
				elapsedMs,
				restartIdle,
			};
		},
		{ questions: true },
	);
}

export async function standingPair(
	variant: Variant,
	fresh: () => FindingModel,
) {
	const order: Arm[] = randomInt(2)
		? ["records", "questions"]
		: ["questions", "records"];
	const trials = [];
	const models = [fresh(), fresh()] as const;
	if (models[0] === models[1] || models[0].maximum !== models[1].maximum)
		throw Error("Use fresh models with equal allowances");
	for (const [index, arm] of order.entries())
		trials.push(await standingTrial(arm, variant, models[index]));
	return trials;
}
