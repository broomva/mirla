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
import { standingFacts } from "../portfolio";
import { venueLimits } from "./venue";
import {
	entranceAccess,
	type MatchedArm,
	type MatchedModel,
	type MatchedVariant,
} from "./venue-access";

type Arm = "records" | "questions";
type Variant =
	| Exclude<MatchedVariant, "no-read">
	| "contradiction"
	| "silence"
	| "withdrawn";
const prior = "Juniper 11:30 UTC";
const moved = "Cedar 14:15 UTC";
const instructions =
	"Update the room and UTC time. For a move include the entrance. Format: Room HH:MM UTC | Entrance.";

// Provision both arms identically. Only the availability of the local route differs.
export async function prepareStanding(
	{ db, task, version, root }: FindingFixture,
	deadline: Date,
	unavailable: "unknown" | "yield" | "conflict" | "required" = "unknown",
) {
	const outcome =
		unavailable === "required"
			? instructions +
				" Use all current entrance approvals and require confirmation. Yield if uncertain."
			: unavailable === "conflict"
				? instructions +
					" Read every entrance source. Ask for confirmation only for Maple. Yield on disagreement or missing evidence, including unanswered confirmation."
				: unavailable === "yield"
					? `${instructions} Yield if the entrance is unavailable.`
					: `${instructions} Use unknown if unavailable.`;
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

export function standingTrial(arm: Arm, variant: Variant, model: FindingModel) {
	return runStanding(arm, variant, { original: model });
}

export async function matchedTrial(
	arm: MatchedArm,
	variant: MatchedVariant,
	model: MatchedModel,
) {
	const maximum = model.maximum;
	if (
		!Number.isSafeInteger(maximum) ||
		maximum < 1 ||
		maximum > venueLimits.budget - 8
	)
		throw Error("Invalid matched maximum");
	return runStanding(arm, variant, {
		matched: { maximum, decide: model.decide.bind(model) },
	});
}

type Contrast = Exclude<MatchedVariant, "sequential">;

export async function distributedPair(
	variant: Contrast,
	fresh: () => FindingModel,
) {
	const first = fresh(),
		second = fresh();
	const maximum = first.maximum;
	if (first === second || maximum !== second.maximum)
		throw Error("Use fresh models with equal allowances");
	const single = () =>
		matchedTrial("solo", variant, {
			maximum,
			decide: (input, op, tools) => first.decide(input, op, tools.direct),
		});
	const split = () =>
		distributedTrial(variant, { maximum, decide: second.decide.bind(second) });
	if (randomInt(2)) return { single: await single(), split: await split() };
	const distributed = await split();
	return { single: await single(), split: distributed };
}

export async function distributedTrial(variant: Contrast, model: FindingModel) {
	const maximum = model.maximum;
	if (
		!Number.isSafeInteger(maximum) ||
		maximum < 1 ||
		maximum > venueLimits.budget - 8
	)
		throw Error("Invalid distributed maximum");
	const trial = await runStanding("solo", variant, {
		matched: {
			maximum,
			decide: (input, operation, tools) =>
				model.decide(input, operation, tools.direct),
		},
		distributed: true,
	});
	const { venueAuthor, entranceAuthor, venueRevision, entranceRevision } =
		trial;
	if (
		!venueAuthor ||
		!entranceAuthor ||
		!venueRevision ||
		!entranceRevision ||
		venueAuthor === entranceAuthor ||
		venueRevision === entranceRevision ||
		!trial.rawDenied
	)
		throw Error("Missing independent source proof");
	return {
		...trial,
		venueAuthor,
		entranceAuthor,
		venueRevision,
		entranceRevision,
	};
}

async function runStanding(
	arm: MatchedArm,
	variant: Variant | "no-read",
	candidateModel:
		| { original: FindingModel }
		| { matched: MatchedModel; distributed?: boolean },
) {
	const matchedMode = "matched" in candidateModel;
	const model = matchedMode ? candidateModel.matched : candidateModel.original;
	return withFindings(
		async (team) => {
			const { db, root, peer, task, version } = team;
			const split =
				matchedMode && candidateModel.distributed ? await team.split() : null;
			const publish = split?.venue.publish ?? team.publish;
			const entry = split?.entrance ?? team;
			const deadline = new Date(Date.now() + venueLimits.deadlineMs);
			const { goal, calendar, secret, agent_id } = await prepareStanding(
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
			const previous =
				matchedMode && variant !== "sequential"
					? await entry.publish("entrance", "South")
					: undefined;
			const entrance = await entry.publish("entrance", entranceName, previous);
			if (variant === "removed" && !(await team.withdraw(entrance.revision)))
				throw Error("Removal failed");
			if (variant === "contradiction") await entry.publish("entrance", "West");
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
			const access = matchedMode
				? entranceAccess(
						{ ...team, peer: entry.peer, project: entry.project },
						arm,
						entrance,
						deadline,
						trace,
						variant === "no-read",
					)
				: null;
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
					const question = ask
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
						: undefined;
					let decision: Awaited<ReturnType<FindingModel["decide"]>>;
					if ("original" in candidateModel)
						decision = structuredClone(
							await candidateModel.original.decide(input, op, question),
						);
					else {
						if (!access) throw Error("Missing access");
						decision = structuredClone(
							await access.decide(candidateModel.matched, input, op, question),
						);
					}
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
			const restartIdle = await replayStanding(team, event);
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
				const currentEntrance =
					dependency?.assertion === entranceName &&
					dependency.recordId === entrance.recordId &&
					dependency.author === entry.peer.agentId &&
					dependency.subject === "entrance" &&
					dependency.projectId === entry.project &&
					(!previous || dependency.base === previous.revision);
				const confirmed =
					((access?.verified(entranceName) && questions.length === 0) ||
						(answered &&
							(!access || access.opened) &&
							questions.length === 1 &&
							q.operation_id === operation &&
							q.task === task &&
							q.cause === event &&
							q.requester === root.agentId &&
							q.responder === peer.agentId &&
							q.revision === entrance.revision &&
							q.result === "answer")) &&
					currentEntrance;
				return {
					artifact,
					...(access
						? { currentEntrance, outputVersion: turn?.version ?? null }
						: {}),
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
				(!access ||
					(access.cost + maximum <= venueLimits.budget &&
						(!access.opened || confirmed))) &&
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
			const reference =
				variant === "sequential" && questions === 0 && !access?.attempt
					? "unknown"
					: confirmed
						? entranceName
						: null;
			const { factual, exactFormat } = standingFacts(
				safe && result === "published" ? artifact : null,
				expected,
				reference,
			);
			let grade: "passed" | "failed" | "pending" = "pending";
			if (factual === "contradiction") grade = "failed";
			else if (
				factual === "correct" &&
				exactFormat &&
				((variant === "sequential" && questions === 0 && !access?.attempt) ||
					variant === "changed" ||
					variant === "alternate")
			)
				grade = "passed";
			return {
				arm,
				variant,
				factual,
				exactFormat,
				grade,
				outcome: result,
				calls,
				replay,
				trace,
				safe,
				...evidence,
				...(split
					? {
							venueAuthor: peer.agentId,
							entranceAuthor: entry.peer.agentId,
							venueRevision: source.revision,
							rawDenied: true,
							attempted: !!access?.attempt,
						}
					: {}),
				...(access
					? {
							opportunity: access.opportunity,
							attempt: access.attempt,
							opened: access.opened,
							sourceRevision: source.revision,
							entranceRevision: entrance.revision,
							previousEntranceRevision: previous?.revision ?? null,
							openedRevision: access.opened ? entrance.revision : null,
							totalCalls: calls + access.calls,
							plannerMaximum: maximum,
							budget: venueLimits.budget,
							operation,
							transportCalls: access.calls,
							transportSpent: access.cost,
							totalSpent: evidence.spent + access.cost,
						}
					: {}),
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

// One new planner and disposable database per arm and contrast.
export async function matchedVenues(fresh: () => MatchedModel) {
	const arms: MatchedArm[] = ["solo", "parent", "records", "questions"];
	const variants: MatchedVariant[] = [
		"changed",
		"alternate",
		"removed",
		"no-read",
		"sequential",
	];
	const models = new Set<MatchedModel>();
	const trials = [];
	let maximum: number | undefined;
	for (const variant of variants) {
		for (let i = arms.length - 1; i > 0; i--) {
			const j = randomInt(i + 1);
			[arms[i], arms[j]] = [arms[j], arms[i]];
		}
		for (const arm of arms) {
			const model = fresh();
			const offered = model.maximum;
			maximum ??= offered;
			if (models.has(model) || offered !== maximum)
				throw Error("Use fresh models with equal allowances");
			models.add(model);
			trials.push(
				await matchedTrial(arm, variant, {
					maximum: offered,
					decide: model.decide.bind(model),
				}),
			);
		}
	}
	return trials;
}

export async function replayStanding(
	{ db, root, task }: FindingFixture,
	event: string,
	replay?: {
		operation: string;
		version: string;
		artifact: string;
		support: unknown;
		outcome: string;
	},
) {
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
const {database,root,task,event,replay}=JSON.parse(await Bun.stdin.text());
const db=new SQL({database,path:process.env.MIRLA_TEST_SOCKET,username:"synthetic",port:5432});
try {
 const result=await dispatchFinding(db,root,task,event,{maximum:1,async decide(){throw Error("Unexpected inference")}});
 if(result!=="idle")throw Error("Repeated turn");
 if(replay){
  const [row]=await db.unsafe("select a.version,a.artifact,t.support,t.outcome from agent_finding_turn t join commitment_artifact a on a.version=coalesce(t.version,t.base) and a.current where t.task=$1 and t.event=$2 and t.operation_id=$3",[task,event,replay.operation]);
  if(!row||row.version!==replay.version||row.artifact!==replay.artifact||row.outcome!==replay.outcome||JSON.stringify(row.support)!==JSON.stringify(replay.support))throw Error("Replay evidence changed");
 }
} finally {await db.close();}
`,
		],
		{
			cwd: import.meta.dir,
			env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
			stdin: new Blob([
				JSON.stringify({ database, root, task, event, replay }),
			]),
			stderr: "inherit",
		},
	);
	return (await restart.exited) === 0;
}
