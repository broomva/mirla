import assert from "node:assert/strict";
import { createHash, createHmac, randomInt } from "node:crypto";
import { createWorker, type Host, runBranch } from "../../../apps/worker";
import {
	type FindingFixture,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	scripted,
	syntheticHost,
	syntheticTeam,
} from "../../../apps/worker/handoff";
import type { JourneyActor } from "../../../apps/worker/journey";
import { joined } from "../../../apps/worker/tools";
import { inbox } from "../../../packages/agents/handoffs";
import { Events, envelope } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { ExecutionDenied } from "../../../packages/identity";
import type { EveModel, EveTool } from "../../../packages/runtime";
import { admitLocalSource, authority } from "./local-source";
import { brief, initialPlan } from "./replan-grade";
import {
	appointmentModel,
	available,
	choiceBrief,
	isolatedModel,
	prepareTransit,
	type Trial,
} from "./travel-choice";
import { inspectTravel } from "./travel-evidence";
import { travelFeedback } from "./travel-guard";
import { type PeerRun, type PeerTrial, peerJournal } from "./travel-peer";
import { exitPair, type ProcessPair } from "./travel-peer-exit";
import {
	type ExitTrial,
	type Interrupted,
	interruptLease,
	PeerInterruption,
	type RecoveryTrial,
} from "./travel-peer-recovery";
import {
	answerCitation,
	answerModel,
	askTool,
	confirmation,
	finishQuestion,
	type QuestionTrial,
	questionBrief,
	subscribeTrip,
} from "./travel-questions";
import type { Project } from "./travel-records";
import {
	projectCitation,
	projectModel,
	projectTool,
	type RecordTrial,
	recordBrief,
	resumeEvent,
	shareTransit,
} from "./travel-records";
import type { ReportScope } from "./travel-verification";
import {
	directCitation,
	directModel,
	readReport,
	teamModel,
} from "./travel-verification";
import { travelProcess } from "./travel-watch";

type Models = Readonly<Record<JourneyActor, EveModel>>;
type Variant = "move" | "stale" | "withdrawn";
function publication(input: string) {
	try {
		const value = JSON.parse(input);
		if (
			typeof value?.completion === "string" &&
			value.plan &&
			typeof value.plan === "object" &&
			!Array.isArray(value.plan)
		) {
			return {
				completion: value.completion,
				plan: value.plan,
			};
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return null;
}

export function runTravel(
	models: Models,
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	return exerciseTravel(false, models, variant, time);
}

export function runGuardedTravel(
	models: Models,
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	return exerciseTravel(true, models, variant, time);
}

type MatchedRole = "solo" | "planner" | "verifier";
export async function runMatchedTravel(
	fresh: (role: MatchedRole) => EveModel,
	variant: "move" | "stale" = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	return pair(fresh, variant, time);
}
export function runTravelChoice(
	fresh: (role: MatchedRole) => EveModel,
	trial: Trial = "move",
) {
	assert(["move", "remove", "swap", "stale"].includes(trial));
	return pair(fresh, trial === "stale" ? "stale" : "move", "12:00", trial);
}
async function pair(
	fresh: (role: MatchedRole) => EveModel,
	variant: "move" | "stale",
	time: "11:45" | "12:00",
	trial?: Trial,
) {
	assert(variant === "move" || variant === "stale");
	const order = randomInt(2)
		? (["solo", "team"] as const)
		: (["team", "solo"] as const);
	const used = new Set<EveModel>();
	const take = (role: MatchedRole) => {
		const model = fresh(role);
		assert(model && !used.has(model), "Supply a fresh travel model per role");
		used.add(model);
		return model;
	};
	const results: Partial<
		Record<"solo" | "team", Awaited<ReturnType<typeof exerciseTravel>>>
	> = {};
	for (const arm of order) {
		const models =
			arm === "solo"
				? { root: take("solo") }
				: { root: take("planner"), peer: take("verifier") };
		results[arm] = await exerciseTravel(
			true,
			models,
			variant,
			time,
			true,
			trial,
		);
	}
	const { solo, team } = results;
	assert(solo && team && solo.goal !== team.goal);
	assert.deepEqual(solo.conditions, team.conditions);
	return { order, solo, team };
}

type RecordRole = "solo" | "records" | "resumed";
interface RecordRun {
	trial: QuestionTrial;
	questions?: boolean;
	respondent?: PeerRun;
	recovery?: ExitTrial;
	exit?: ExitRun;
	team?: FindingFixture;
	secret: string;
	resume: () => EveModel;
}

export async function runTravelRecords(
	fresh: (role: RecordRole) => EveModel,
	trial: RecordTrial = "move",
) {
	assert(["move", "swap", "restart", "withdraw", "supersede"].includes(trial));
	const order = randomInt(2)
		? (["solo", "records"] as const)
		: (["records", "solo"] as const);
	const used = new Set<EveModel>();
	function take(role: RecordRole) {
		const model = fresh(role);
		assert(
			model && !used.has(model),
			"Supply a fresh model for each records trial and restart",
		);
		used.add(model);
		return model;
	}
	const results: Partial<
		Record<"solo" | "records", Awaited<ReturnType<typeof exerciseTravel>>>
	> = {};
	for (const arm of order) {
		const secret = crypto.randomUUID();
		const run = (team?: FindingFixture) =>
			exerciseTravel(
				true,
				{ root: take(arm) },
				"move",
				"12:00",
				true,
				trial === "swap" ? "swap" : "move",
				{ trial, team, secret, resume: () => take("resumed") },
			);
		results[arm] =
			arm === "solo"
				? await run()
				: await withFindings(run, { privateNote: secret });
	}
	const { solo, records } = results;
	assert(solo && records && solo.goal !== records.goal);
	assert.deepEqual(solo.conditions, records.conditions);
	return { order, solo, records };
}

type QuestionRole =
	"records" | "questions" | "recordsResume" | "questionsResume";
export async function runTravelQuestions(
	fresh: (role: QuestionRole) => EveModel,
	trial: QuestionTrial = "move",
) {
	assert(
		[
			"move",
			"swap",
			"restart",
			"withdraw",
			"supersede",
			"decline",
			"silence",
			"conflict",
		].includes(trial),
	);
	const order = randomInt(2)
		? (["records", "questions"] as const)
		: (["questions", "records"] as const);
	const used = new Set<EveModel>();
	function take(role: QuestionRole) {
		const model = fresh(role);
		assert(
			model && !used.has(model),
			"Supply a fresh planner per arm and restart",
		);
		used.add(model);
		return model;
	}
	const results: Partial<
		Record<"records" | "questions", Awaited<ReturnType<typeof exerciseTravel>>>
	> = {};
	for (const arm of order) {
		const secret = crypto.randomUUID();
		const questions = arm === "questions";
		results[arm] = await withFindings(
			(team) =>
				exerciseTravel(
					true,
					{ root: take(arm) },
					"move",
					"12:00",
					true,
					trial === "swap" ? "swap" : "move",
					{
						trial,
						team,
						secret,
						questions,
						resume: () => take(questions ? "questionsResume" : "recordsResume"),
					},
				),
			{ questions, privateNote: secret },
		);
	}
	const { records, questions } = results;
	assert(records && questions && records.goal !== questions.goal);
	assert.deepEqual(records.conditions, questions.conditions);
	assert(records.question && questions.question);
	return {
		order,
		records: { ...records, question: records.question },
		questions: { ...questions, question: questions.question },
	};
}

export async function runTravelPeer(
	fresh: (role: "planner" | "peer" | "resumed") => EveModel,
	trial: PeerTrial = "move",
) {
	assert(
		[
			"move",
			"swap",
			"withdraw",
			"stale",
			"unavailable",
			"restart",
			"revoke",
		].includes(trial),
	);
	return exercisePeer(fresh, trial);
}
export async function runTravelPeerRecovery(
	fresh: Parameters<typeof runTravelPeer>[0],
	trial: RecoveryTrial = "recover",
) {
	assert(
		["recover", "missing", "withdraw", "permission", "expired"].includes(trial),
	);
	const result = await exercisePeer(fresh, "move", trial);
	assert(result.interruption);
	return { ...result, interruption: result.interruption };
}
interface ExitRun {
	peerUnits?: number;
	path: string;
	processes?: ProcessPair;
}
export async function runTravelPeerExit(
	path: string,
	trial: ExitTrial = "recover",
	peerUnits?: number,
) {
	assert(
		[
			"recover",
			"missing",
			"withdraw",
			"expired",
			"permission",
			"deadline",
		].includes(trial),
	);
	if (peerUnits !== undefined)
		assert(Number.isSafeInteger(peerUnits) && peerUnits >= 0);
	const exit: ExitRun = { path, peerUnits };
	const result = await exercisePeer(
		() => scripted(() => assert.fail("Parent cannot run inference")),
		"move",
		trial,
		exit,
	);
	assert(result.interruption && exit.processes);
	assert.equal(result.stopReason, exit.processes.status);
	return {
		...result,
		interruption: result.interruption,
		processes: exit.processes,
	};
}
async function exercisePeer(
	fresh: Parameters<typeof runTravelPeer>[0],
	trial: PeerTrial,
	recovery?: ExitTrial,
	exit?: ExitRun,
) {
	const secret = crypto.randomUUID();
	const used = new Set<EveModel>();
	function take(role: Parameters<typeof fresh>[0]) {
		const model = fresh(role);
		assert(
			model && !used.has(model),
			"Supply a fresh model for each actor and restart",
		);
		used.add(model);
		return model;
	}
	const result = await withFindings(
		(team) =>
			exerciseTravel(
				true,
				{ root: take("planner") },
				"move",
				"12:00",
				true,
				trial === "swap" ? "swap" : "move",
				{
					trial:
						trial === "revoke"
							? "withdraw"
							: trial === "restart"
								? "restart"
								: "move",
					team,
					secret,
					questions: true,
					resume: () => take("resumed"),
					recovery,
					exit,
					respondent: {
						trial,
						fresh: () => isolatedModel(take("peer"), secret),
					},
				},
			),
		{ questions: true, privateNote: secret },
	);
	assert(result.question && result.peerDecision !== undefined);
	return {
		...result,
		question: result.question,
		peerDecision: result.peerDecision,
	};
}

async function exerciseTravel(
	guarded: boolean,
	models: { root: EveModel; peer?: EveModel },
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
	matched = false,
	trial?: Trial,
	records?: RecordRun,
) {
	const solo = !models.peer;
	assert(!solo || matched);
	assert(["move", "stale", "withdrawn"].includes(variant));
	assert(["11:45", "12:00"].includes(time));
	let result: Awaited<ReturnType<typeof inspectTravel>> | undefined;
	const runTravelFixture = async (
		model: EveModel,
		exercise: (
			fixture: Pick<
				FindingFixture,
				"db" | "root" | "peer" | "task" | "version"
			>,
		) => Promise<void>,
	) => {
		if (records?.team) return exercise(records.team);
		return syntheticTeam(model, exercise);
	};
	await runTravelFixture(
		models.root,
		async ({ db, root, peer, task, version }) => {
			const { scope: source } = await admitLocalSource(db, root, "calendar");
			const report = crypto.randomUUID();
			await db`update commitment_artifact set resource='itinerary',artifact=${initialPlan} where version=${version}`;
			const [prior] =
				await db`select artifact from commitment_artifact where version=${version} and resource='itinerary' and current and not conflict`;
			const instruction = trial
				? choiceBrief
				: matched
					? "Verify the assigned report. Use calendar.read with {} when available and cite its read ID. Otherwise delegate only the report and cite the reopened completion ID. Call publish with the ID as completion"
					: "Delegate venue verification with only the report. Reopen the completion before calling publish with its id as completion";
			const paired = records?.questions !== undefined;
			const assignment = {
				outcome: `${paired ? `${questionBrief} ` : ""}${records ? `${recordBrief} ` : ""}${instruction} and the itinerary object as plan. Stay quiet. ${guarded ? "If a proposal is rejected, use the feedback to revise it within budget or yield. " : ""}${brief} Previous itinerary: ${prior.artifact}`,
				inputs: { report, ...(paired ? { itinerary: version } : {}) },
				stop: "Wait after one revision or a gap",
				success: "A feasible saved itinerary",
				audience: "owner",
				capabilities: [
					"compute",
					"initiative",
					"watch_resource",
					...(paired ? ["records.read"] : []),
					...(records?.questions ? ["records.ask"] : []),
					...(trial ? ["transit.read"] : []),
					...(records?.team ? ["records.discover", "records.open"] : []),
					...(solo && !trial ? ["calendar.read"] : []),
					...(solo
						? []
						: ["agents.discover", "agents.delegate", "agents.message"]),
					"publish",
				],
			};
			const [{ goal }] =
				await db`update commitment_task set assignment=${assignment},share=16 where id=${task} returning goal`;
			await db`update commitment_goal set ceiling=16,mandate=${assignment} where id=${goal}`;
			await db`update commitment_revision set mandate=${assignment} where goal=${goal}`;

			const transit = trial
				? await prepareTransit(db, root, goal, report, trial)
				: undefined;
			const project =
				records?.team && transit
					? await shareTransit(records.team, transit.finding)
					: undefined;
			let replacement: EveModel | undefined;
			await db`create table travel_revision(operation text primary key, batch uuid, completion text, plan uuid)`;
			await db`create table travel_observation(operation text,task uuid,report uuid,citation text,primary key(operation,citation))`;
			if (records?.respondent) await peerJournal(db);
			const initial =
				paired && project ? await subscribeTrip(project) : undefined;
			await travelProcess(db, root, source, true);
			const base = syntheticHost(db, models.root, solo ? undefined : [peer]);
			const watches = await new Events(db, base.key).list(source);
			assert.equal(watches.length, 1);
			assert.equal(watches[0].state, "active");
			const signal = new AbortController().signal;
			const update = { venue: "Cedar", meeting: `2027-01-12T${time}-06:00` };
			const text = JSON.stringify(update);
			const id = createHash("sha256")
				.update(report + text)
				.digest("hex");
			const change = {
				resource: "venue",
				version: 1,
				occurredAt: new Date(),
				parent: null,
				id,
			};
			const signature = createHmac("sha256", base.key(source))
				.update(envelope(source, change))
				.digest();
			const receive = () =>
				createWorker(base, root, source).receive(change, signature);
			await receive();
			const [{ batch }] =
				await db`select event_id as batch from commitment_event where task=${task} and not processed`;
			// Materialize only the content addressed by the authenticated batch.
			await db.begin(async (tx) => {
				const evidence = await new Events(joined(tx), base.key).evidence(
					source,
					batch,
				);
				assert.deepEqual([...evidence.changes], [change]);
				if (!transit)
					await tx`insert into commitment_artifact(version,goal,resource,artifact,current,conflict) values(${report},${goal},'report',${text},true,false)`;
			});
			const appointment =
				initial && project && records
					? await confirmation(project, initial, text, records.trial)
					: undefined;
			const route = records?.questions ? appointment : undefined;
			const scope = {
				db,
				root,
				source,
				key: base.key,
				change,
				batch,
				report,
				transit,
			};
			let interrupted: Interrupted | undefined;
			const host = travelHost(
				base,
				scope,
				{ task, peer, version, goal, text, prior, guarded, solo, variant },
				project,
				route,
				records,
				() => ({ replacement, interrupted }),
				records?.recovery
					? () => {
							throw new PeerInterruption();
						}
					: undefined,
			);
			const dispatch = async () => {
				const { status } = await createWorker(host, root, source).dispatch(
					signal,
				);
				if (status === "budget" && (solo || trial)) return;
				assert.equal(status, "waiting");
			};
			if (records?.exit) {
				assert(records.recovery && project && route && transit);
				const { ref, change: updated, appointment: approved, cause } = route;
				const pair = await exitPair(
					project,
					records.exit.path,
					records.recovery,
					{
						settings: {
							task,
							peer,
							version,
							goal,
							text,
							prior,
							guarded,
							solo,
							variant,
						},
						scope: { root, source, transit, batch, report, change },
						route: {
							ref,
							change: updated,
							appointment: approved,
							cause,
							trial: route.trial,
						},
						project: project.team.project,
						peerUnits: records.exit.peerUnits,
						requestDeadline:
							records.recovery === "expired"
								? undefined
								: new Date(
										Date.now() +
											(records.recovery === "deadline" ? 3500 : 60000),
									).toISOString(),
						secret: records.secret,
					},
				);
				interrupted = pair.interrupted;
				records.exit.processes = pair.processes;
			} else {
				if (records?.recovery && project) {
					await assert.rejects(dispatch(), PeerInterruption);
					await travelProcess(db, root, source, false);
					interrupted = await interruptLease(project, records.recovery);
					replacement = records.resume();
				}
				await dispatch();
			}
			let replayBranch: (() => Promise<unknown>) | undefined;
			const requests =
				await db`select branch from agent_event where cause is null`;
			assert(requests.length <= 1);
			if (models.peer && !trial)
				assert(requests.length, "The team control requires delegation");
			const branch = requests[0]?.branch;
			if (models.peer && branch) {
				const child = syntheticHost(
					db,
					teamModel(
						scope,
						branch,
						transit ? isolatedModel(models.peer, transit.secret) : models.peer,
						true,
					),
					[peer],
				);
				replayBranch = () => runBranch(child, peer, branch, 1, signal);
				const outcome = await replayBranch();
				if (trial && outcome === "declined") assert.equal(trial, "stale");
				else assert.equal(outcome, "complete");
				if (variant === "stale" && outcome === "complete")
					await new Goals(db).edit(root, "report", report, "Superseded");
				if (variant === "withdrawn")
					await db`update agent_identity set state='retired' where agent_id=${peer.agentId ?? null}`;
				await dispatch();
			}
			if (
				project &&
				records &&
				["restart", "withdraw", "supersede"].includes(records.trial)
			) {
				const [paused] =
					await db`select from travel_observation o join commitment_effect f on f.operation_id=o.citation where f.capability in ('records.open','records.ask') and not exists(select from travel_revision) and exists(select from commitment_task where id=${task} and reason<>'budget')`;
				if (paused) {
					await travelProcess(db, root, source, false);
					if (records.trial === "withdraw")
						assert(await project.team.withdraw(project.ref.revision));
					if (records.trial === "supersede") {
						const successor = await project.team.publish(
							"transit",
							JSON.stringify({ closed: "rail" }),
							project.ref,
						);
						await project.team.verifyIsolation(successor);
					}
					replacement = records.resume();
					assert(await new Goals(db).wake(root, task, 1, resumeEvent));
					await dispatch();
					assert(!(await new Goals(db).wake(root, task, 1, resumeEvent)));
				}
			}
			const inspection = trial
				? {
						questions: records?.questions,
						executed: !!records?.respondent,
						interrupted,
						team: !solo,
						records: !!project,
						resumed: !!replacement || !!records?.exit,
					}
				: undefined;
			const before = await inspectTravel(
				db,
				root,
				branch ? peer : null,
				inspection,
			);
			// A report the planner never sees never reaches the supersession point.
			const skipped = !branch && before.plannerViews === 0;
			assert.equal(before.current, variant !== "stale" || skipped);
			if (skipped) assert.equal(before.grade, "pending");
			if (branch) assert.equal(before.peerActive, variant !== "withdrawn");
			if (variant !== "move") assert.equal(before.publications, 0);
			await receive();
			assert.equal(await new Goals(db).wake(root, task, 1, batch), false);
			if (replayBranch) {
				const replay = replayBranch();
				if (variant === "withdrawn")
					await assert.rejects(replay, ExecutionDenied);
				else assert.equal(await replay, "idle");
			}
			await travelProcess(db, root, source, false);
			if (records?.respondent && before.branch)
				assert.equal(
					await new Goals(db).claim(peer, before.branch, 1, 60000),
					null,
				);
			result = await inspectTravel(db, root, branch ? peer : null, inspection);
			assert.deepEqual(result, before);
			if (records) assert(!JSON.stringify(result).includes(records.secret));
		},
	);
	assert(result);
	return result;
}

export interface TravelSettings {
	task: string;
	peer: FindingFixture["peer"];
	version: string;
	goal: string;
	text: string;
	prior: { artifact: string };
	guarded: boolean;
	solo: boolean;
	variant: Variant;
}
export function travelHost(
	base: Host,
	scope: ReportScope,
	settings: TravelSettings,
	project?: Project,
	route?: Awaited<ReturnType<typeof confirmation>>,
	records?: Pick<RecordRun, "secret" | "respondent">,
	state: () => {
		replacement?: EveModel;
		interrupted?: Interrupted;
	} = () => ({}),
	interrupt?: () => never,
): Host {
	const { task, peer, version, goal, text, prior, guarded, solo, variant } =
		settings;
	const { db, root, source, transit, batch, report, change } = scope;
	return {
		...base,
		start(turn) {
			const runtime = base.start(turn);
			const { replacement, interrupted } = state();
			const lease = turn.claim.lease;
			if (interrupted) assert.notEqual(lease.fence, interrupted.original);
			const publish: EveTool = {
				maximum: 1,
				async run(input, d) {
					await d.guard(source);
					const parsed = publication(input);
					if (!parsed)
						return {
							actual: 0,
							evidence: "Expected a completion ID and itinerary object",
						};
					const { completion, plan } = parsed;
					return db.begin(async (tx) => {
						const client = joined(tx);
						let verified: {
							id: string;
							version: string;
							artifact: string;
						} | null = null;
						if (solo || transit) {
							verified = await directCitation(tx, scope, lease, completion);
						}
						if (project && !verified)
							verified = await projectCitation(
								tx,
								scope,
								lease,
								project,
								completion,
							);
						if (route && !verified)
							verified = await answerCitation(
								tx,
								scope,
								lease,
								route,
								completion,
								!!records?.respondent,
							);
						const viaPeer = !solo && !verified;
						if (viaPeer) {
							const [reply] = await inbox(client, root, lease);
							if (
								reply?.kind === "work.completed" &&
								!reply.gap &&
								reply.sender === peer.agentId
							)
								verified = reply;
						}
						if (
							!verified ||
							verified.id !== completion ||
							verified.version !== report ||
							verified.artifact !== (transit?.finding ?? text)
						)
							return {
								actual: 0,
								evidence: "Missing current verification",
							};
						const evidence = await new Events(client, base.key).evidence(
							source,
							batch,
						);
						assert.deepEqual([...evidence.changes], [change]);
						const previous =
							await tx`select artifact from commitment_artifact where goal=${goal} and resource='itinerary' and version=${version} and current and not conflict`;
						if (previous[0]?.artifact !== prior.artifact)
							return { actual: 0, evidence: "Itinerary changed" };
						if (guarded) {
							// Keep the verifier's grant pinned through the itinerary commit.
							if (viaPeer) await pin(tx, peer, true);
							if (transit) {
								const seen =
									await tx`select 1 from travel_observation where task=${task} and citation=${completion} and report=${report}`;
								if (!seen.length || !(await available(tx, transit, plan.legs)))
									return {
										actual: 0,
										evidence: "Check current transit availability.",
									};
							}
							const feedback = travelFeedback(
								input,
								plan,
								JSON.parse(transit ? text : verified.artifact),
								JSON.parse(previous[0].artifact),
							);
							if (feedback) return { actual: 0, evidence: feedback };
						}
						const artifact = JSON.stringify(plan);
						const saved = await new Goals(client).publish(
							root,
							lease,
							"itinerary",
							version,
							artifact,
						);
						assert(!saved.conflict);
						await tx`insert into travel_revision values(${d.id},${batch},${verified.id},${saved.version})`;
						return {
							actual: 1,
							artifact: saved.version,
							evidence: saved.version,
						};
					});
				},
			};
			const tools = new Map<string, () => EveTool>([
				["publish", () => publish],
			]);
			if (solo || transit)
				tools.set(transit ? "transit.read" : "calendar.read", () =>
					readReport(scope, lease),
				);
			let model = replacement ?? runtime.model;
			if (transit) model = isolatedModel(model, transit.secret);
			if (project && records) {
				for (const name of ["records.discover", "records.open"] as const)
					tools.set(name, () => projectTool(scope, lease, project, name));
				model = projectModel(
					scope,
					lease,
					project,
					isolatedModel(model, records.secret),
				);
			}
			if (route) {
				tools.set("records.ask", () =>
					askTool(scope, lease, route, records?.respondent),
				);
				model = answerModel(scope, lease, route, model, !!records?.respondent);
			}
			if (!solo) model = teamModel(scope, task, model, false);
			if (solo || transit)
				model = directModel(scope, lease, model, variant === "stale");
			if (transit)
				model = appointmentModel(
					db,
					source,
					base.key,
					batch,
					change,
					text,
					model,
				);
			return {
				...runtime,
				model,
				identity: authority(db),
				tools,
				async finishCall(name, observation) {
					if (route && records?.respondent && name === "records.ask")
						await finishQuestion(
							scope,
							lease,
							route,
							records.respondent,
							observation.evidence,
							turn.signal,
							!interrupted ? interrupt : undefined,
						);
					return null;
				},
			};
		},
	};
}
