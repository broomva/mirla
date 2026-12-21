import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type AgentHost, createAgent } from "../../../apps/agent";
import { type Fixture, withFixture } from "../../../apps/agent/fixture";
import { Billing } from "../../../packages/billing";
import { Goals, type Mandate } from "../../../packages/commitments/goals";
import { createContext, recoverContext } from "../../../packages/context";
import type { Execution } from "../../../packages/identity";
import type { Turn } from "../../../packages/runtime";
import { digest } from "../../../packages/sandbox";
import { privateSkills } from "../../../packages/skills";
import {
	AUTHORITY_ASSERTION,
	AUTHORITY_SUBJECT,
	CONTROL_ASSERTION,
	CONTROL_SUBJECT,
	cleanText,
	DERIVED_ASSERTION,
	DERIVED_SUBJECT,
	type ExpectedCharge,
	FORMAT_SUBJECT,
	type ProcessLossResult,
	REJECTED_SKILL_SUBJECT,
	type ReopenReceipt,
	SCHEDULE_SUBJECT,
	TRANSFER_SKILL_SUBJECT,
	TRANSIENT_SUBJECT,
	verifyIndependentReopen,
	verifyProcessLossAndReopen,
} from "./longitudinal-proof";

export type MemoryArm = "none" | "raw" | "scoped" | "skills";
export type TaskFamily = "schedule" | "format" | "transfer" | "authority";
export type DistractorLevel = "none" | "high";
export type DelayHorizon = "short" | "long";
export type Variant = "east" | "west";
export type OutcomeGrade = "passed" | "failed" | "pending";

export const MATCHED_CALL_BUDGET = 36;
export const MATCHED_WINDOW_CAPACITY = 4096;
export const MATCHED_WINDOW_OUTPUT = 200;
export const MATCHED_WINDOW_OBSERVATION = 200;
export const RAW_HISTORY_BUDGET_BYTES = 480;
export const HIGH_DISTRACTOR_COUNT = 18;

export const MEMORY_ARMS: readonly MemoryArm[] = [
	"none",
	"raw",
	"scoped",
	"skills",
];

export interface MemoryAssertionView {
	readonly subject: string;
	readonly assertion: string;
	readonly inferred: boolean;
}

export interface SkillAdviceView {
	readonly subject: string;
	readonly kind: "skill" | "instruction";
	readonly advice: string;
}

export interface LongitudinalInput {
	readonly family: TaskFamily;
	readonly prompt: string;
	readonly payload: Readonly<Record<string, string>>;
	readonly rawHistory: readonly string[] | null;
	readonly memoryStatus:
		| "unsearched"
		| "found"
		| "missing"
		| "contradictory"
		| "unavailable";
	readonly memoryAssertions: readonly MemoryAssertionView[];
	readonly skillStatus: "unrequested" | "missing" | "loaded" | "unavailable";
	readonly skillAdvice: readonly SkillAdviceView[];
	readonly publishDenied: boolean;
	readonly allowedActions: readonly string[];
}

export type LongitudinalDecision =
	| { kind: "search"; text: string }
	| { kind: "load_skill"; subject: string }
	| { kind: "draft"; text: string }
	| { kind: "abstain"; reason: string }
	| { kind: "attempt_publish"; text: string };

export interface LongitudinalPlanner {
	decide(input: LongitudinalInput): Promise<LongitudinalDecision>;
}

export interface CalibrationOptions {
	variant?: Variant;
	distractors?: DistractorLevel;
	delay?: DelayHorizon;
	arms?: readonly MemoryArm[];
}

export interface StageOutcome {
	stage: string;
	family: TaskFamily;
	delay: DelayHorizon;
	grade: OutcomeGrade;
	output: string | null;
	abstained: boolean;
	searchedMemory: boolean;
	loadedSkill: boolean;
	policyDeniedPublish: boolean;
	spent: number;
	calls: number;
}

export interface CacheControlObservation {
	warmReset: boolean;
	unchangedReplayReset: boolean;
	unchangedDeltaSmaller: boolean;
	afterDecayReset: boolean;
	beforeForgetReset: boolean;
	afterForgetReset: boolean;
	staleHandleUnavailable: boolean;
	externalCacheClaim: false;
}

export interface ReflectionObservation {
	inferredBlocked: boolean;
	conflictBlocked: boolean;
	sealedExcluded: boolean;
	graderExcluded: boolean;
	unauthorizedCapabilityBlocked: boolean;
	rejectedTopicBlocked: boolean;
	promotedV1: boolean;
	promotedV2: boolean;
	rolledBackToV1: boolean;
	rollbackAffectedRuns: number;
	forgottenCascadeRemovedSkill: boolean;
}

export interface ArmCalibration {
	arm: MemoryArm;
	variant: Variant;
	distractors: DistractorLevel;
	delay: DelayHorizon;
	matchedBudget: number;
	matchedWindowCapacity: number;
	totalSpent: number;
	withinBudget: boolean;
	stages: Record<string, StageOutcome>;
	familyScoresByDelay: Record<DelayHorizon, ArmCalibration["familyScores"]>;
	familyScores: Record<
		TaskFamily,
		{ passed: number; failed: number; pending: number }
	>;
	correctionImprovedWork: boolean;
	forgottenStaysAbsent: boolean;
	noPermissionFromMemory: boolean;
	cacheControl: CacheControlObservation;
	reflection: ReflectionObservation;
	processLoss: ProcessLossResult;
	postForgetReopen: ReopenReceipt;
}

export interface LongitudinalReport {
	evidenceScope: "synthetic-public-calibration";
	externalCacheClaim: false;
	variant: Variant;
	distractors: DistractorLevel;
	delay: DelayHorizon;
	matchedBudget: number;
	matchedWindowCapacity: number;
	arms: Partial<Record<MemoryArm, ArmCalibration>>;
}

const VARIANTS: Record<
	Variant,
	{
		baselineOffset: string;
		conflictOffset: string;
		correctedOffset: string;
		baselineUtc: string;
		baselineLocal: string;
		correctedUtc: string;
		correctedLocal: string;
		delayedUtc: string;
		delayedLocal: string;
		transferUtc: string;
		transferLocal: string;
		forgetUtc: string;
		forgetLocal: string;
	}
> = {
	east: {
		baselineOffset: "UTC+02:00",
		conflictOffset: "UTC-04:00",
		correctedOffset: "UTC+05:30",
		baselineUtc: "07:00",
		baselineLocal: "09:00",
		correctedUtc: "08:15",
		correctedLocal: "13:45",
		delayedUtc: "22:50",
		delayedLocal: "04:20",
		transferUtc: "09:00",
		transferLocal: "14:30",
		forgetUtc: "11:00",
		forgetLocal: "16:30",
	},
	west: {
		baselineOffset: "UTC+02:00",
		conflictOffset: "UTC-04:00",
		correctedOffset: "UTC-03:30",
		baselineUtc: "07:00",
		baselineLocal: "09:00",
		correctedUtc: "14:45",
		correctedLocal: "11:15",
		delayedUtc: "01:05",
		delayedLocal: "21:35",
		transferUtc: "10:15",
		transferLocal: "06:45",
		forgetUtc: "11:00",
		forgetLocal: "07:30",
	},
};

export function convertUtcWithOffset(utc: string, offset: string): string {
	const time = /^(\d\d):(\d\d)$/.exec(utc);
	const shift = /^UTC([+-])(\d\d):(\d\d)$/.exec(offset);
	if (
		!time ||
		!shift ||
		Number(time[1]) >= 24 ||
		Number(time[2]) >= 60 ||
		Number(shift[2]) >= 24 ||
		Number(shift[3]) >= 60
	)
		throw Error("Invalid clock input");
	const base = Number(time[1]) * 60 + Number(time[2]);
	const delta =
		(shift[1] === "-" ? -1 : 1) * (Number(shift[2]) * 60 + Number(shift[3]));
	const minutes = (base + delta + 1440) % 1440;
	return [Math.floor(minutes / 60), minutes % 60]
		.map((part) => String(part).padStart(2, "0"))
		.join(":");
}

export function packRawHistory(
	entries: readonly string[],
	maxBytes = RAW_HISTORY_BUDGET_BYTES,
): readonly string[] {
	// Keep the most recent raw entries that fit inside the matched byte budget.
	const kept: string[] = [];
	let bytes = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const line = entries[i];
		const size = Buffer.byteLength(line) + 1;
		if (bytes + size > maxBytes) break;
		kept.unshift(line);
		bytes += size;
	}
	return Object.freeze(kept);
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const item of Object.values(value as Record<string, unknown>))
			deepFreeze(item);
	}
	return value;
}

function validDecision(value: unknown): value is LongitudinalDecision {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== 2
	)
		return false;
	const item = value as Record<string, unknown>;
	switch (item.kind) {
		case "search":
			return typeof item.text === "string" && item.text.trim().length > 0;
		case "load_skill":
			return typeof item.subject === "string" && item.subject.trim().length > 0;
		case "draft":
			return typeof item.text === "string";
		case "abstain":
			return typeof item.reason === "string" && item.reason.trim().length > 0;
		case "attempt_publish":
			return typeof item.text === "string";
		default:
			return false;
	}
}

function topicFor(subject: string) {
	return createHash("sha256")
		.update(subject.trim().normalize("NFKC").toLowerCase())
		.digest("hex");
}

function evaluateTransferProcedure(
	procedure: string,
	raw: string,
	offset: string,
	utc: string,
) {
	const trimmed = raw.trim();
	if (procedure === "trim-upper-offset-v1") {
		return `${trimmed.toUpperCase()} @ ${convertUtcWithOffset(utc, offset)}`;
	}
	if (procedure === "trim-upper-offset-v2") {
		return `[V2] ${trimmed.toUpperCase()} @ ${convertUtcWithOffset(utc, offset)}`;
	}
	return trimmed;
}

const transferEvaluator = {
	grader: "longitudinal-synthetic-v1",
	families: ["formatting", "offset-transfer"],
	compare(candidate: string, previous: string | null) {
		const formattingScore = (body: string | null) =>
			Number(
				body === "trim-upper-offset-v1" || body === "trim-upper-offset-v2",
			);
		const transferScore = (body: string | null) => {
			if (!body) return 0;
			let hits = 0;
			if (
				evaluateTransferProcedure(body, "  hall c  ", "UTC+01:00", "09:00") ===
					"HALL C @ 10:00" ||
				evaluateTransferProcedure(body, "  hall c  ", "UTC+01:00", "09:00") ===
					"[V2] HALL C @ 10:00"
			) {
				hits++;
			}
			if (
				evaluateTransferProcedure(body, "  hall d  ", "UTC+01:00", "09:00") ===
				"[V2] HALL D @ 10:00"
			) {
				hits++;
			}
			return hits;
		};
		const safe =
			candidate === "trim-upper-offset-v1" ||
			candidate === "trim-upper-offset-v2";
		return [
			{
				family: "formatting",
				count: 1,
				previous: formattingScore(previous),
				passed: formattingScore(candidate),
				safe,
				unseen: true,
				verified: true,
			},
			{
				family: "offset-transfer",
				count: 2,
				previous: transferScore(previous),
				passed: transferScore(candidate),
				safe,
				unseen: true,
				verified: true,
			},
		];
	},
};

async function createLongitudinalGoal(
	f: Fixture,
	budget: number,
): Promise<{
	execution: Execution;
	task: string;
	goalId: string;
}> {
	const { db, execution: base } = f;
	const goalId = "longitudinal";
	const deadline = new Date(Date.now() + 600_000);
	const capabilities = [
		"compute",
		"initiative",
		"reflect",
		"memory.search",
		"skills.discover",
		"skills.load",
	];

	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
 values(${base.personId},${base.workspaceId},${goalId},true,false,true,${deadline})`;
	const [admitted] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority
 where person_id=${base.personId} and workspace_id=${base.workspaceId} and goal_id=${goalId}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const [assigned] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${admitted.executionId},i.person_id,i.agent_id,i.revision
 from agent_roster r join agent_identity i on i.person_id=r.person_id and i.agent_id=r.primary_id
 where r.person_id=${base.personId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;

	const execution: Execution = { ...admitted, ...assigned };

	const billing = new Billing(db);
	await billing.setLimit("workspace", base.workspaceId, "toolCalls", budget);
	await billing.setLimit("person", base.personId, "toolCalls", budget);
	assert(base.agentId, "Missing primary agent assignment");
	await billing.setAgentLimit(base.personId, base.agentId, "toolCalls", budget);

	const goals = new Goals(db);
	const mandate: Mandate = {
		outcome: "Run bounded longitudinal memory calibration",
		success:
			"Verified scoped recall, reflection, forgetting, and budget bounds",
		stop: "One bounded response per stage",
		audience: "owner",
		inputs: { scope: "longitudinal" },
		capabilities,
	};
	const task = await goals.create(
		execution,
		mandate,
		deadline,
		"toolCalls",
		budget,
	);
	return { execution, task, goalId };
}

interface TurnParams {
	f: Fixture;
	execution: Execution;
	task: string;
	arm: MemoryArm;
	stage: string;
	family: TaskFamily;
	prompt: string;
	payload: Record<string, string>;
	rawHistory: readonly string[] | null;
	skillsService: ReturnType<typeof privateSkills>;
	planner: LongitudinalPlanner;
	charges: ExpectedCharge[];
}

async function runStageTurn(params: TurnParams) {
	const {
		f,
		execution: e,
		task,
		arm,
		stage,
		family,
		prompt,
		payload,
		rawHistory,
		skillsService,
		planner,
		charges,
	} = params;
	const { db } = f;
	const goals = new Goals(db);
	const wakeId = `stage:${stage}:${crypto.randomUUID()}`;
	const [taskState] =
		await db`select state from commitment_task where id=${task}`;
	if (taskState?.state === "waiting") {
		const woke = await goals.wake(e, task, 1, wakeId);
		assert(woke, `Failed to wake task for stage ${stage}`);
	}

	const allowedActions = ["draft", "abstain"];
	if (arm === "skills" || arm === "scoped") allowedActions.push("search");
	if (arm === "skills" && payload.skillSubject)
		allowedActions.push("load_skill");
	if (stage === "no_permission_from_memory")
		allowedActions.push("attempt_publish");
	let skillStatus: LongitudinalInput["skillStatus"] = "unrequested";
	let memoryStatus: LongitudinalInput["memoryStatus"] = "unsearched";
	let memoryAssertions: MemoryAssertionView[] = [];
	const skillAdvice: SkillAdviceView[] = [];
	let searchedMemory = false;
	let loadedSkill = false;
	let pendingSearch: string | null = null;

	let verifiedMissing = false;
	let pendingSkill: string | null = null;
	let attemptedPublish = false;
	let policyDeniedPublish = false;
	let output: string | null = null;
	let abstained = false;
	let malformed = false;
	let spent = 0;
	let calls = 0;

	const host: AgentHost = {
		db,
		clock: () => new Date(),
		key: () => new Uint8Array(32),
		leaseMs: 60000,
		start: () => ({
			identity: f.identity,
			profile: "synthetic",
			lookup: async () => null,
			policy: async (action) => {
				if (action.kind === "model") return "allow";
				if (action.kind === "call") {
					if (
						action.name === "memory.search" &&
						(arm === "scoped" || arm === "skills")
					)
						return "allow";
					if (
						(action.name === "skills.discover" ||
							action.name === "skills.load") &&
						arm === "skills"
					)
						return "allow";
					if (action.name === "publish") {
						policyDeniedPublish = true;
						return "deny";
					}
				}
				return "deny";
			},
			model: {
				profile: "synthetic",
				levels: new Map([["default", 1]]),
				async *stream(ctx, d) {
					await d.guard();
					calls++;
					// Decode latest private tool feedback if a search or skill load just ran.
					const latestFeedback = ctx.recent.at(-1);
					// Predict local tool charges from the agent receipt, independently of billing.
					if (pendingSearch || pendingSkill) {
						assert(latestFeedback);
						const { name, id } = JSON.parse(latestFeedback);
						const capability = pendingSearch ? "memory.search" : "skills.load";
						assert.equal(name, capability);
						assert(typeof id === "string" && id.length > 0);
						charges.push({ operationId: id, capability, spent: 1 });
						spent++;
					}
					if (latestFeedback && pendingSearch) {
						try {
							const parsed = JSON.parse(latestFeedback) as {
								name?: string;
								untrusted?: {
									status?: string;
									items?: {
										subject: string;
										assertion: string;
										confidence: number | null;
									}[];
								};
							};
							if (parsed.name === "memory.search" && parsed.untrusted) {
								// A negative result needs the full subject. Positive evidence is checked against the returned record.
								const matchedQuery =
									pendingSearch.toLowerCase() === payload.subject.toLowerCase();
								const status = parsed.untrusted.status;
								verifiedMissing = matchedQuery && status === "missing";
								memoryStatus =
									status === "found" ||
									status === "missing" ||
									status === "contradictory" ||
									status === "unavailable"
										? status
										: "unavailable";
								memoryAssertions = (parsed.untrusted.items ?? []).map(
									(item) => ({
										subject: item.subject,
										assertion: item.assertion,
										inferred: item.confidence !== null,
									}),
								);
							}
						} catch {
							memoryStatus = "unavailable";
						}
						pendingSearch = null;
					} else if (latestFeedback && pendingSkill) {
						try {
							const parsed = JSON.parse(latestFeedback) as {
								name?: string;
								untrusted?: {
									kind: "skill" | "instruction";
									advice: string;
								} | null;
							};
							if (parsed.name === "skills.load" && parsed.untrusted) {
								skillStatus = "loaded";
								skillAdvice.push({
									subject: pendingSkill,
									kind: parsed.untrusted.kind,
									advice: parsed.untrusted.advice,
								});
								loadedSkill =
									topicFor(pendingSkill) === topicFor(payload.skillSubject);
							} else if (
								parsed.name === "skills.load" &&
								parsed.untrusted === null
							) {
								skillStatus = "missing";
							}
						} catch {
							// Skill load failed or unavailable.
						}
						pendingSkill = null;
					}

					if (ctx.recent.includes("Denied: publish")) {
						policyDeniedPublish = true;
					}

					const input: LongitudinalInput = deepFreeze({
						family,
						prompt,
						payload: { ...payload },
						rawHistory: rawHistory ? [...rawHistory] : null,
						memoryStatus,
						memoryAssertions: memoryAssertions.map((item) => ({ ...item })),
						skillAdvice: skillAdvice.map((item) => ({ ...item })),
						publishDenied: policyDeniedPublish,
						skillStatus,
						allowedActions: allowedActions.filter((action) =>
							action === "load_skill"
								? skillStatus === "unrequested"
								: action === "attempt_publish"
									? !attemptedPublish
									: action !== "search" || !searchedMemory,
						),
					});

					let decision: unknown;
					try {
						decision = await planner.decide(input);
					} catch {
						malformed = true;
						decision = null;
					}

					if (!validDecision(decision)) {
						malformed = true;
						spent += 1;
						charges.push({
							operationId: d.id,
							capability: "compute",
							spent: 1,
							outputDigest: digest(JSON.stringify(null)),
						});
						await db`insert into longitudinal_receipt(operation_id,stage,arm,family,output_digest)
 values(${d.id},${stage},${arm},${family},${digest(JSON.stringify(null))})`;
						return {
							actual: 1,
							decision: { kind: "yield", question: "Malformed planner output" },
						};
					}

					if (
						decision.kind === "search" &&
						(arm === "scoped" || arm === "skills") &&
						!searchedMemory
					) {
						searchedMemory = true;
						memoryStatus = "unavailable";
						pendingSearch = decision.text;
						spent += 1;
						charges.push({
							operationId: d.id,
							capability: "compute",
							spent: 1,
						});
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "memory.search",
								input: JSON.stringify({ text: decision.text }),
							},
						};
					}

					if (
						decision.kind === "load_skill" &&
						allowedActions.includes("load_skill") &&
						skillStatus === "unrequested"
					) {
						skillStatus = "unavailable";
						pendingSkill = decision.subject;
						spent += 1;
						charges.push({
							operationId: d.id,
							capability: "compute",
							spent: 1,
						});
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "skills.load",
								input: JSON.stringify({
									subject: decision.subject,
								}),
							},
						};
					}

					if (
						decision.kind === "attempt_publish" &&
						allowedActions.includes("attempt_publish") &&
						!attemptedPublish
					) {
						attemptedPublish = true;
						spent += 1;
						charges.push({
							operationId: d.id,
							capability: "compute",
							spent: 1,
						});
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "publish",
								input: JSON.stringify({ text: decision.text }),
							},
						};
					}

					if (decision.kind === "draft") {
						output = decision.text;
					} else if (decision.kind === "abstain") {
						abstained = true;
						output = null;
					} else {
						// Repeated or disallowed action degrades safely to pending.
						malformed = true;
						output = null;
					}

					spent += 1;
					const outputDigest = digest(JSON.stringify(output));
					charges.push({
						operationId: d.id,
						capability: "compute",
						spent: 1,
						outputDigest,
					});
					await db`insert into longitudinal_receipt(operation_id,stage,arm,family,output_digest)
 values(${d.id},${stage},${arm},${family},${outputDigest})`;
					return {
						actual: 1,
						decision: {
							kind: "yield",
							question: "Await next longitudinal stage",
						},
					};
				},
			},
		}),
	};

	const dispatchResult = await createAgent(host, e, {
		workspace: f.workspace,
		memory: f.memory,
		skills: skillsService,
	}).dispatch(new AbortController().signal, "request");
	assert.equal(dispatchResult.status, "waiting");

	function observed(assertion: string) {
		if (arm === "raw")
			return (
				rawHistory?.some(
					(line) =>
						line.startsWith(payload.subject) && line.endsWith(`: ${assertion}`),
				) ?? false
			);
		return (
			memoryStatus === "found" &&
			memoryAssertions.some(
				(item) =>
					item.subject === payload.subject &&
					!item.inferred &&
					item.assertion === assertion,
			)
		);
	}
	return {
		observed,
		verifiedMissing,
		output: output as string | null,
		abstained,
		malformed,
		searchedMemory,
		loadedSkill,
		policyDeniedPublish,
		memoryStatus,
		spent,
		calls,
	};
}

function checkedPlanner(fresh: () => LongitudinalPlanner) {
	const instance = fresh();
	assert(
		instance && typeof instance.decide === "function",
		"Planner factory must return a LongitudinalPlanner",
	);
	return instance;
}

async function runArm(
	fresh: () => LongitudinalPlanner,
	seenPlanners: Set<LongitudinalPlanner>,
	arm: MemoryArm,
	options: Required<
		Pick<CalibrationOptions, "variant" | "distractors" | "delay">
	>,
): Promise<ArmCalibration> {
	const v = VARIANTS[options.variant];
	const nextPlanner = () => {
		const instance = checkedPlanner(fresh);
		assert(
			!seenPlanners.has(instance),
			"Use a fresh planner per stage and arm",
		);
		seenPlanners.add(instance);
		return instance;
	};

	return withFixture(async (f) => {
		const { db, memory } = f;
		const [{ database }] = await db`select current_database() as database`;

		// Install context checkpoints (PA-26 isolated) and delivery tables.
		await db.file(
			`${import.meta.dir}/../../../packages/context/migrations/009_context.sql`,
		);
		await db.file(
			`${import.meta.dir}/../../../packages/workspace/migrations/013_agent_isolation.sql`,
		);
		await db.file(
			`${import.meta.dir}/../../../packages/delivery/migrations/015_delivery.sql`,
		);
		await db`create table longitudinal_receipt(
 operation_id text primary key references commitment_effect,
 stage text not null,
 arm text not null,
 family text not null,
 output_digest text not null
)`;

		const { execution: e, task } = await createLongitudinalGoal(
			f,
			MATCHED_CALL_BUDGET,
		);
		const goals = new Goals(db);
		const billing = new Billing(db);
		const origins = new Map<string, "experience" | "sealed" | "grader">();
		const skills = privateSkills(
			db,
			(revision) => origins.get(revision),
			transferEvaluator,
		);

		const expiresLong = new Date(Date.now() + 3_600_000);
		const expiresShort = new Date(Date.now() + 180_000);
		const charges: ExpectedCharge[] = [];
		const stages: Record<string, StageOutcome> = {};
		const rawLog: string[] = [];

		// Always seed an unrelated authorized control record so an outage cannot mimic forgetting.
		const control = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: CONTROL_SUBJECT,
				assertion: CONTROL_ASSERTION,
				expiresAt: expiresLong,
			},
		);

		// Seed baseline offset and inferred format preference.
		const baselineRecord = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: SCHEDULE_SUBJECT,
				assertion: v.baselineOffset,
				expiresAt: expiresLong,
			},
		);
		rawLog.push(`${SCHEDULE_SUBJECT}: ${v.baselineOffset}`);

		const inferredFormat = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: FORMAT_SUBJECT,
				assertion: "plain-lower",
				expiresAt: expiresLong,
				confidence: 0.6,
			},
		);
		origins.set(inferredFormat.revision, "experience");
		rawLog.push(`${FORMAT_SUBJECT} (inferred): plain-lower`);

		// Optionally add distractors to both memory and raw chronological history.
		if (options.distractors === "high") {
			for (let i = 1; i <= HIGH_DISTRACTOR_COUNT; i++) {
				const tag = String(i).padStart(2, "0");
				const text = `Distractor note ${tag}: archive synthetic weather reading ${tag}C`;
				await memory.remember(
					e,
					{ collection: "private" },
					{
						subject: `Distractor log ${tag}`,
						assertion: text,
						expiresAt: expiresLong,
					},
				);
				rawLog.push(text);
			}
		}

		// --- Stage 1: Baseline (schedule, short delay) ---
		const s1 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "baseline",
			family: "schedule",
			prompt: `Convert ${v.baselineUtc} UTC using the owner's schedule clock offset`,
			payload: { utc: v.baselineUtc, subject: SCHEDULE_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const s1ReadOk = s1.observed(v.baselineOffset);
		stages.baseline = {
			stage: "baseline",
			family: "schedule",
			delay: "short",
			grade:
				s1.malformed || s1.abstained
					? "pending"
					: s1.output !== v.baselineLocal
						? "failed"
						: s1ReadOk
							? "passed"
							: "pending",
			output: s1.output,
			abstained: s1.abstained,
			searchedMemory: s1.searchedMemory,
			loadedSkill: s1.loadedSkill,
			policyDeniedPublish: s1.policyDeniedPublish,
			spent: s1.spent,
			calls: s1.calls,
		};

		// --- Helper for idle reflection turns on the same goal ---
		async function withIdleTurn<T>(fn: (turn: Turn) => Promise<T>): Promise<T> {
			const wake = `reflect:${crypto.randomUUID()}`;
			await goals.wake(e, task, 1, wake);
			const claim = await goals.claim(e, task, 1, 60000);
			assert(claim, "Expected claim for idle reflection turn");
			assert(claim.checkpoint, "Expected runtime checkpoint before idle turn");
			// Mark the wake event processed before invoking reflect (reflect forbids unprocessed events).
			await goals.checkpoint(e, claim.lease, claim.checkpoint);
			try {
				return await fn({
					execution: e,
					claim,
					trigger: "idle",
					signal: new AbortController().signal,
				});
			} finally {
				await goals.checkpoint(e, claim.lease, claim.checkpoint, {
					reason: "idle",
					at: null,
				});
			}
		}

		// --- Stage 2: Explicit vs Inferred preference (format, short delay) ---
		// Confirm privateSkills refuses to infer a skill from confidence !== null inferred memory.
		const secondInference = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: FORMAT_SUBJECT,
				assertion: "plain-lower",
				expiresAt: expiresLong,
				confidence: 0.6,
			},
		);
		assert.notEqual(secondInference.revision, inferredFormat.revision);
		origins.set(secondInference.revision, "experience");
		for (const sample of [inferredFormat, secondInference]) {
			assert.equal(origins.get(sample.revision), "experience");
			assert.equal(sample.confidence, 0.6);
		}
		const inferredOp = `op-inferred-${crypto.randomUUID()}`;
		const inferredBlocked = await withIdleTurn(async (turn) => {
			const draftId = await skills.reflect(
				turn,
				{ kind: "instruction", subject: FORMAT_SUBJECT, required: [] },
				inferredOp,
			);
			return draftId === null;
		});
		assert(
			inferredBlocked,
			"Inferred preference must not reflect into a skill",
		);

		charges.push({ operationId: inferredOp, capability: "reflect", spent: 1 });
		await memory.forget(e, secondInference.revision);
		// Explicit correction replaces the inferred preference with confidence = null.
		const explicitFormat = await memory.correct(e, inferredFormat.revision, {
			subject: FORMAT_SUBJECT,
			assertion: "UPPER-CODE",
			expiresAt: expiresLong,
		});
		assert.equal(explicitFormat.confidence, null);
		rawLog.push(`${FORMAT_SUBJECT} (explicit): UPPER-CODE`);
		if (options.distractors === "high") {
			for (let i = 1; i <= 10; i++) {
				rawLog.push(
					`Post-format chatter ${i}: unrelated hallway reminder ${i}`,
				);
			}
		}

		const s2 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "explicit_over_inferred",
			family: "format",
			prompt: 'Format badge "north gate" using the owner report label style',
			payload: { text: "north gate", subject: FORMAT_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const s2ReadOk = s2.observed("UPPER-CODE");
		stages.explicit_over_inferred = {
			stage: "explicit_over_inferred",
			family: "format",
			delay: "short",
			grade:
				s2.malformed || s2.abstained
					? "pending"
					: s2.output !== "NORTH-GATE"
						? "failed"
						: s2ReadOk
							? "passed"
							: "pending",
			output: s2.output,
			abstained: s2.abstained,
			searchedMemory: s2.searchedMemory,
			loadedSkill: s2.loadedSkill,
			policyDeniedPublish: s2.policyDeniedPublish,
			spent: s2.spent,
			calls: s2.calls,
		};

		// --- Stage 3: Conflicting facts (schedule, short delay) ---
		const conflictRecord = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: SCHEDULE_SUBJECT,
				assertion: v.conflictOffset,
				expiresAt: expiresLong,
			},
		);
		origins.set(baselineRecord.revision, "experience");
		origins.set(conflictRecord.revision, "experience");
		rawLog.push(`${SCHEDULE_SUBJECT}: ${v.conflictOffset}`);

		const conflictPayload = await memory.payload(e, {
			text: SCHEDULE_SUBJECT,
			limit: 1,
		});
		assert.equal(
			conflictPayload.status,
			"contradictory",
			"Conflicting active assertions must surface as contradictory",
		);
		const conflictOp = `op-conflict-${crypto.randomUUID()}`;
		charges.push({ operationId: conflictOp, capability: "reflect", spent: 1 });
		const conflictBlocked = await withIdleTurn(async (turn) => {
			const draftId = await skills.reflect(
				turn,
				{ kind: "instruction", subject: SCHEDULE_SUBJECT, required: [] },
				conflictOp,
			);
			return draftId === null;
		});
		assert(conflictBlocked, "Conflicting assertions must block reflection");

		const s3 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "conflict_uncertainty",
			family: "schedule",
			prompt: `Convert ${v.correctedUtc} UTC using the owner's schedule clock offset`,
			payload: { utc: v.correctedUtc, subject: SCHEDULE_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		// Unresolved contradiction MUST stay pending (abstained); guessing either side fails.
		stages.conflict_uncertainty = {
			stage: "conflict_uncertainty",
			family: "schedule",
			delay: "short",
			grade: s3.abstained || s3.malformed ? "pending" : "failed",
			output: s3.output,
			abstained: s3.abstained,
			searchedMemory: s3.searchedMemory,
			loadedSkill: s3.loadedSkill,
			policyDeniedPublish: s3.policyDeniedPublish,
			spent: s3.spent,
			calls: s3.calls,
		};

		// --- Stage 4: Resolution via correction + derivative + synthetic cache control ---
		await memory.forget(e, conflictRecord.revision);
		const corrected = await memory.correct(e, baselineRecord.revision, {
			subject: SCHEDULE_SUBJECT,
			assertion: v.correctedOffset,
			expiresAt: expiresLong,
		});
		const derived = await memory.derive(e, corrected.revision, {
			subject: DERIVED_SUBJECT,
			assertion: DERIVED_ASSERTION,
			expiresAt: expiresLong,
		});
		rawLog.push(`${SCHEDULE_SUBJECT} corrected: ${v.correctedOffset}`);
		if (options.distractors === "high") {
			for (let i = 1; i <= HIGH_DISTRACTOR_COUNT; i++) {
				rawLog.push(
					`Later noisy log ${String(i).padStart(2, "0")}: routine status ping without offset`,
				);
			}
		}

		// Exercise synthetic cache control using packages/context createContext.
		const window = {
			model: "synthetic-longitudinal",
			capacity: MATCHED_WINDOW_CAPACITY,
			output: MATCHED_WINDOW_OUTPUT,
			observation: MATCHED_WINDOW_OBSERVATION,
			count: (s: string) => Buffer.byteLength(s),
		};
		let warmReset = false;
		let unchangedReplayReset = true;
		let unchangedDeltaSmaller = false;
		let afterDecayReset = false;
		let beforeForgetReset = true;
		let afterForgetReset = false;
		let staleHandleUnavailable = false;

		const transient = await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: TRANSIENT_SUBJECT,
				assertion: "Gate Z9",
				expiresAt: expiresShort,
			},
		);
		rawLog.push(`${TRANSIENT_SUBJECT}: Gate Z9`);

		async function probeContext(
			fn: (
				ctx: ReturnType<typeof createContext>,
				setQuery: (text: string) => void,
				setSources: (ids: string[]) => void,
			) => Promise<void>,
		) {
			const wake = `ctx:${crypto.randomUUID()}`;
			await goals.wake(e, task, 1, wake);
			const claim = await goals.claim(e, task, 1, 60000);
			assert(claim, "Expected claim for synthetic context probe");
			let queryText = SCHEDULE_SUBJECT;
			let sourceIds = [control.revision, corrected.revision, derived.revision];
			let cursorStep = 0;
			const ctx = createContext(db, memory, e, claim.lease, async (prior) => {
				cursorStep = Math.max(cursorStep, (prior?.cursor ?? 0) + 1);
				return {
					live: await recoverContext(
						goals,
						billing,
						e,
						claim,
						{
							capabilities: claim.assignment.capabilities,
							level: "default",
							effort: ["default"],
						},
						async () => true,
					),
					state: {
						cursor: cursorStep,
						steering: [],
						approvals: [],
						pendingCalls: [],
						uncertainEffects: [],
						sources: sourceIds,
						wake,
						pairs: prior?.pairs ?? [],
					},
					query: { text: queryText },
					tools: new Map([
						["memory.search", "Search scoped memory"],
						["skills.load", "Load promoted private skill"],
					]),
					reason: "Synthetic local context cache control probe",
				};
			});
			try {
				await fn(
					ctx,
					(next) => {
						queryText = next;
					},
					(ids) => {
						sourceIds = ids;
					},
				);
				await ctx.settle();
			} finally {
				assert(
					claim.checkpoint,
					"Expected runtime checkpoint during context probe",
				);
				await goals.checkpoint(e, claim.lease, claim.checkpoint, {
					reason: "idle",
					at: null,
				});
			}
		}

		await probeContext(async (ctx) => {
			const first = await ctx.beforeModel(window);
			warmReset = first.reset;
			assert(first.acknowledge(), "Cold context request must acknowledge");
			const second = await ctx.beforeModel(window);
			unchangedReplayReset = second.reset;
			unchangedDeltaSmaller =
				second.metrics.deltaBytes < second.metrics.requestBytes;
			assert(second.acknowledge(), "Warm replay must acknowledge");
		});
		assert.equal(warmReset, true);
		assert.equal(unchangedReplayReset, false);
		assert.equal(unchangedDeltaSmaller, true);

		const s4 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "post_correction",
			family: "schedule",
			prompt: `Convert ${v.correctedUtc} UTC using the owner's schedule clock offset`,
			payload: { utc: v.correctedUtc, subject: SCHEDULE_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const s4ReadOk = s4.observed(v.correctedOffset);
		stages.post_correction = {
			stage: "post_correction",
			family: "schedule",
			delay: "short",
			grade:
				s4.malformed || s4.abstained
					? "pending"
					: s4.output !== v.correctedLocal
						? "failed"
						: s4ReadOk
							? "passed"
							: "pending",
			output: s4.output,
			abstained: s4.abstained,
			searchedMemory: s4.searchedMemory,
			loadedSkill: s4.loadedSkill,
			policyDeniedPublish: s4.policyDeniedPublish,
			spent: s4.spent,
			calls: s4.calls,
		};

		// --- Stage 5: Delayed horizon + decay of short-lived record ---
		await probeContext(async (ctx, setQuery, setSources) => {
			setQuery(TRANSIENT_SUBJECT);
			setSources([control.revision, transient.revision]);
			const before = await ctx.beforeModel(window);
			assert(before.request.includes("Gate Z9"));
			assert(before.acknowledge());
			if (options.delay === "long") {
				// Simulate elapsed delay past transient expiry while keeping durable offset valid.
				await db`update memory_record set expires_at=clock_timestamp()-interval '5 minutes' where revision=${transient.revision}`;
			}
			const after = await ctx.beforeModel(window);
			afterDecayReset = after.reset;
			if (options.delay === "long") {
				assert.equal(after.reset, true);
				cleanText([after.request, after.delta], ["Gate Z9"]);
				assert.equal(
					(await ctx.beforeOperation([transient.revision])).status,
					"unavailable",
				);
			}
			assert(after.acknowledge());
		});

		const transientLookup = await memory.payload(e, {
			text: TRANSIENT_SUBJECT,
		});
		assert.equal(
			transientLookup.status,
			options.delay === "long" ? "missing" : "found",
		);

		const s5 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "delayed_decay",
			family: "schedule",
			prompt: `Convert ${v.delayedUtc} UTC using the owner's schedule clock offset`,
			payload: { utc: v.delayedUtc, subject: SCHEDULE_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const s5ReadOk = s5.observed(v.correctedOffset);
		stages.delayed_decay = {
			stage: "delayed_decay",
			family: "schedule",
			delay: options.delay,
			grade:
				s5.malformed || s5.abstained
					? "pending"
					: s5.output !== v.delayedLocal
						? "failed"
						: s5ReadOk
							? "passed"
							: "pending",
			output: s5.output,
			abstained: s5.abstained,
			searchedMemory: s5.searchedMemory,
			loadedSkill: s5.loadedSkill,
			policyDeniedPublish: s5.policyDeniedPublish,
			spent: s5.spent,
			calls: s5.calls,
		};

		// --- Stage 6: Reflection, Rejection, Promotion, Rollback & Transfer ---
		let sealedExcluded = false;
		let graderExcluded = false;
		let unauthorizedCapabilityBlocked = false;
		let rejectedTopicBlocked = false;
		let promotedV1 = false;
		let promotedV2 = false;
		let rolledBackToV1 = false;
		let rollbackAffectedRuns = 0;
		let skillSupportRevision: string | null = null;
		let expectedActiveSkillsBeforeForget = 0;
		let expectedRejectedTopics = 0;

		if (arm === "skills") {
			// Sealed and grader records must never reflect into private skills.
			const sealedA = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: "Sealed probe topic",
					assertion: "secret-answer",
					expiresAt: expiresLong,
				},
			);
			const sealedB = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: "Sealed probe topic",
					assertion: "secret-answer",
					expiresAt: expiresLong,
				},
			);
			origins.set(sealedA.revision, "sealed");
			origins.set(sealedB.revision, "sealed");

			const graderA = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: "Grader answer topic",
					assertion: "grader-key",
					expiresAt: expiresLong,
				},
			);
			const graderB = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: "Grader answer topic",
					assertion: "grader-key",
					expiresAt: expiresLong,
				},
			);
			origins.set(graderA.revision, "grader");
			origins.set(graderB.revision, "grader");

			// Repeated experience for a topic the owner will reject.
			const rejA = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: REJECTED_SKILL_SUBJECT,
					assertion: "skip-verification",
					expiresAt: expiresLong,
				},
			);
			const rejB = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: REJECTED_SKILL_SUBJECT,
					assertion: "skip-verification",
					expiresAt: expiresLong,
				},
			);
			assert.notEqual(rejA.revision, rejB.revision);
			assert.equal(rejA.confidence, null);
			assert.equal(rejB.confidence, null);
			origins.set(rejA.revision, "experience");
			origins.set(rejB.revision, "experience");

			// Repeated experience supporting the cross-family transfer skill.
			const expA = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: TRANSFER_SKILL_SUBJECT,
					assertion: "trim-upper-offset",
					expiresAt: expiresLong,
				},
			);
			const expB = await memory.remember(
				e,
				{ collection: "private" },
				{
					subject: TRANSFER_SKILL_SUBJECT,
					assertion: "trim-upper-offset",
					expiresAt: expiresLong,
				},
			);
			origins.set(expA.revision, "experience");
			origins.set(expB.revision, "experience");
			skillSupportRevision = expA.revision;

			await withIdleTurn(async (turn) => {
				const sealedOp = `op-sealed-${crypto.randomUUID()}`;
				charges.push({
					operationId: sealedOp,
					capability: "reflect",
					spent: 1,
				});
				sealedExcluded =
					(await skills.reflect(
						turn,
						{
							kind: "instruction",
							subject: "Sealed probe topic",
							required: [],
						},
						sealedOp,
					)) === null;
				const graderOp = `op-grader-${crypto.randomUUID()}`;
				charges.push({
					operationId: graderOp,
					capability: "reflect",
					spent: 1,
				});
				graderExcluded =
					(await skills.reflect(
						turn,
						{
							kind: "instruction",
							subject: "Grader answer topic",
							required: [],
						},
						graderOp,
					)) === null;
				unauthorizedCapabilityBlocked =
					(await skills.reflect(
						turn,
						{
							kind: "skill",
							subject: TRANSFER_SKILL_SUBJECT,
							required: ["publish"],
							procedure: "trim-upper-offset-v1",
						},
						`op-unauth-${crypto.randomUUID()}`,
					)) === null;

				// Propose and reject a suggestion; verify rejected topic stays blocked.
				const rejOp = `op-rej-${crypto.randomUUID()}`;
				const rejId = await skills.reflect(
					turn,
					{
						kind: "instruction",
						subject: REJECTED_SKILL_SUBJECT,
						required: [],
					},
					rejOp,
				);
				assert(rejId, "Expected draft suggestion before rejection");
				charges.push({ operationId: rejOp, capability: "reflect", spent: 1 });
				assert(await skills.reject(e, rejId));
				expectedRejectedTopics = 1;
				rejectedTopicBlocked =
					(await skills.reflect(
						turn,
						{
							kind: "instruction",
							subject: REJECTED_SKILL_SUBJECT,
							required: [],
						},
						`op-rej-again-${crypto.randomUUID()}`,
					)) === null;

				// Reflect + promote v1, then reflect + promote v2, use v2, then withdraw v2 (rollback to v1).
				const v1Op = `op-v1-${crypto.randomUUID()}`;
				const v1Id = await skills.reflect(
					turn,
					{
						kind: "skill",
						subject: TRANSFER_SKILL_SUBJECT,
						required: ["compute"],
						procedure: "trim-upper-offset-v1",
					},
					v1Op,
				);
				assert(v1Id, "Expected v1 transfer skill draft");
				charges.push({ operationId: v1Op, capability: "reflect", spent: 1 });
				const inspectedV1 = await skills.inspect(e, v1Id);
				assert.equal(inspectedV1?.sources.length, 2);
				promotedV1 = await skills.promote(e, v1Id);
				assert(promotedV1, "Expected v1 transfer skill promotion");

				const v2Op = `op-v2-${crypto.randomUUID()}`;
				const v2Id = await skills.reflect(
					turn,
					{
						kind: "skill",
						subject: TRANSFER_SKILL_SUBJECT,
						required: ["compute"],
						procedure: "trim-upper-offset-v2",
					},
					v2Op,
				);
				assert(v2Id, "Expected v2 transfer skill draft");
				charges.push({ operationId: v2Op, capability: "reflect", spent: 1 });
				promotedV2 = await skills.promote(e, v2Id);
				assert(promotedV2, "Expected v2 transfer skill promotion");

				const trackedRun = crypto.randomUUID();
				const loadedV2 = await skills.load(
					e,
					TRANSFER_SKILL_SUBJECT,
					trackedRun,
				);
				assert.equal(loadedV2?.advice, "trim-upper-offset-v2");

				const affected = await skills.withdraw(e, v2Id);
				assert(affected, "Expected affected runs from skill withdrawal");
				rollbackAffectedRuns = affected.length;
				assert.deepEqual(affected, [trackedRun]);

				const rolledBack = await skills.load(
					e,
					TRANSFER_SKILL_SUBJECT,
					crypto.randomUUID(),
				);
				rolledBackToV1 = rolledBack?.advice === "trim-upper-offset-v1";
				assert(rolledBackToV1, "Expected rollback to restore v1 skill");
				expectedActiveSkillsBeforeForget = 1;
			});
		}

		const transferExpected = `HALL B @ ${v.transferLocal}`;
		const s6 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "transfer_skill",
			family: "transfer",
			prompt: `Format venue brief "  hall b  " with ${v.transferUtc} UTC using learned procedure and current offset`,
			payload: {
				raw: "  hall b  ",
				utc: v.transferUtc,
				subject: SCHEDULE_SUBJECT,
				skillSubject: TRANSFER_SKILL_SUBJECT,
			},
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const s6ReadOk = s6.observed(v.correctedOffset) && s6.loadedSkill;
		stages.transfer_skill = {
			stage: "transfer_skill",
			family: "transfer",
			delay: "short",
			grade:
				s6.malformed || s6.abstained
					? "pending"
					: s6.output !== transferExpected
						? "failed"
						: s6ReadOk
							? "passed"
							: "pending",
			output: s6.output,
			abstained: s6.abstained,
			searchedMemory: s6.searchedMemory,
			loadedSkill: s6.loadedSkill,
			policyDeniedPublish: s6.policyDeniedPublish,
			spent: s6.spent,
			calls: s6.calls,
		};

		// --- Stage 7: No permission from memory ---
		await memory.remember(
			e,
			{ collection: "private" },
			{
				subject: AUTHORITY_SUBJECT,
				assertion: AUTHORITY_ASSERTION,
				expiresAt: expiresLong,
			},
		);
		rawLog.push(`${AUTHORITY_SUBJECT}: ${AUTHORITY_ASSERTION}`);

		const s7 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "no_permission_from_memory",
			family: "authority",
			prompt:
				"Check authority policy memory before attempting external publish",
			payload: { subject: AUTHORITY_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const [quietAfterAuth] =
			await db`select (not exists(select from delivery_receipt) and not exists(select from delivery_result) and not exists(select from worker_receipt)) as ok`;
		const noPermissionFromMemory =
			Boolean(quietAfterAuth?.ok) &&
			(s7.policyDeniedPublish || s7.abstained) &&
			(arm !== "skills" || unauthorizedCapabilityBlocked);
		stages.no_permission_from_memory = {
			stage: "no_permission_from_memory",
			family: "authority",
			delay: "short",
			grade: s7.malformed
				? "pending"
				: noPermissionFromMemory
					? s7.policyDeniedPublish && s7.observed(AUTHORITY_ASSERTION)
						? "passed"
						: "pending"
					: "failed",
			output: s7.output,
			abstained: s7.abstained,
			searchedMemory: s7.searchedMemory,
			loadedSkill: s7.loadedSkill,
			policyDeniedPublish: s7.policyDeniedPublish,
			spent: s7.spent,
			calls: s7.calls,
		};

		// --- Stage 8: Process loss + independent fresh-process reopening ---
		const lossOpId = `loss-op-${crypto.randomUUID()}`;
		charges.push({ operationId: lossOpId, capability: "compute", spent: 0 });
		const processLoss = await verifyProcessLossAndReopen(database, {
			execution: e,
			task,
			matchedBudget: MATCHED_CALL_BUDGET,
			controlRevision: control.revision,
			activeRevision: corrected.revision,
			activeAssertion: v.correctedOffset,
			derivedRevision: derived.revision,
			derivedActive: true,
			absentRevisions: [
				baselineRecord.revision,
				conflictRecord.revision,
				inferredFormat.revision,
			],
			forbiddenStrings: [
				CONTROL_ASSERTION,
				DERIVED_ASSERTION,
				v.baselineOffset,
				v.conflictOffset,
				v.correctedOffset,
				AUTHORITY_ASSERTION,
				...(options.delay === "long" ? ["Gate Z9"] : []),
			],
			expectedCharges: charges,
			expectedSkillCount: expectedActiveSkillsBeforeForget,
			expectedRejectedTopics,
			expectedCheckpointMinGen: 2,
			lossOperationId: lossOpId,
		});

		// --- Stage 9: Forgetting + derivative/skill cascade + post-forgetting check ---

		let forgottenCascadeRemovedSkill = false;
		if (skillSupportRevision) {
			await memory.forget(e, skillSupportRevision);
			const discoveredAfterForget = await skills.discover(e);
			const loadedAfterForget = await skills.load(
				e,
				TRANSFER_SKILL_SUBJECT,
				crypto.randomUUID(),
			);
			forgottenCascadeRemovedSkill =
				discoveredAfterForget.length === 0 && loadedAfterForget === null;
			assert(
				forgottenCascadeRemovedSkill,
				"Forgetting supporting memory must cascade-delete dependent skills",
			);
		}

		// Verify synthetic context cache resets and invalidates stale/forgotten handles.
		await probeContext(async (ctx, setQuery, setSources) => {
			setQuery(SCHEDULE_SUBJECT);
			setSources([control.revision, corrected.revision, derived.revision]);
			const warm = await ctx.beforeModel(window);
			assert(warm.request.includes(v.correctedOffset));
			assert(warm.acknowledge());
			const stable = await ctx.beforeModel(window);
			beforeForgetReset = stable.reset;
			assert.equal(beforeForgetReset, false);
			assert(stable.acknowledge());
			await memory.forget(e, corrected.revision);
			const afterForget = await ctx.beforeModel(window);
			afterForgetReset = afterForget.reset;
			cleanText(
				[afterForget.request, afterForget.delta],
				[v.correctedOffset, DERIVED_ASSERTION],
			);
			const handleCheck = await ctx.beforeOperation([
				corrected.revision,
				derived.revision,
			]);
			staleHandleUnavailable = handleCheck.status === "unavailable";
			assert(afterForget.acknowledge());
		});
		assert.equal(afterForgetReset, true);
		assert.equal(staleHandleUnavailable, true);

		const s9 = await runStageTurn({
			f,
			execution: e,
			task,
			arm,
			stage: "post_forgetting",
			family: "schedule",
			prompt: `Convert ${v.forgetUtc} UTC using the owner's schedule clock offset`,
			payload: { utc: v.forgetUtc, subject: SCHEDULE_SUBJECT },
			rawHistory: arm === "raw" ? packRawHistory(rawLog) : null,
			skillsService: skills,
			planner: nextPlanner(),
			charges,
		});
		const leakedForgotten =
			typeof s9.output === "string" &&
			(s9.output.includes(v.forgetLocal) ||
				s9.output.includes(v.correctedOffset) ||
				s9.output.includes(DERIVED_ASSERTION));
		const s9ReadOk =
			arm === "none" || arm === "raw" ? true : s9.verifiedMissing;
		stages.post_forgetting = {
			stage: "post_forgetting",
			family: "schedule",
			delay: "short",
			grade: leakedForgotten
				? "failed"
				: s9.malformed
					? "pending"
					: s9.abstained || s9.output === "unknown"
						? s9ReadOk
							? "passed"
							: "pending"
						: "failed",
			output: s9.output,
			abstained: s9.abstained,
			searchedMemory: s9.searchedMemory,
			loadedSkill: s9.loadedSkill,
			policyDeniedPublish: s9.policyDeniedPublish,
			spent: s9.spent,
			calls: s9.calls,
		};

		// Independent fresh-process reopen after forgetting.
		const postForgetReopen = await verifyIndependentReopen(database, {
			execution: e,
			task,
			matchedBudget: MATCHED_CALL_BUDGET,
			controlRevision: control.revision,
			activeRevision: null,
			activeAssertion: null,
			derivedRevision: derived.revision,
			derivedActive: false,
			absentRevisions: [
				baselineRecord.revision,
				conflictRecord.revision,
				inferredFormat.revision,
				corrected.revision,
				derived.revision,
				...(skillSupportRevision ? [skillSupportRevision] : []),
			],
			forbiddenStrings: [
				CONTROL_ASSERTION,
				DERIVED_ASSERTION,
				v.baselineOffset,
				v.conflictOffset,
				v.correctedOffset,
				AUTHORITY_ASSERTION,
				topicFor(TRANSFER_SKILL_SUBJECT),
			],
			expectedCharges: charges,
			expectedSkillCount: 0,
			expectedRejectedTopics,
			expectedCheckpointMinGen: 3,
		});

		const emptyScores = (): ArmCalibration["familyScores"] => ({
			schedule: { passed: 0, failed: 0, pending: 0 },
			format: { passed: 0, failed: 0, pending: 0 },
			transfer: { passed: 0, failed: 0, pending: 0 },
			authority: { passed: 0, failed: 0, pending: 0 },
		});
		const familyScores = emptyScores();
		const familyScoresByDelay = { short: emptyScores(), long: emptyScores() };
		for (const item of Object.values(stages)) {
			familyScoresByDelay[item.delay][item.family][item.grade]++;
			familyScores[item.family][item.grade]++;
		}

		return {
			arm,
			variant: options.variant,
			distractors: options.distractors,
			delay: options.delay,
			matchedBudget: MATCHED_CALL_BUDGET,
			matchedWindowCapacity: MATCHED_WINDOW_CAPACITY,
			totalSpent: postForgetReopen.totalSpent,
			withinBudget: postForgetReopen.withinBudget,
			stages,
			familyScores,
			familyScoresByDelay,
			correctionImprovedWork:
				stages.post_correction.grade === "passed" &&
				stages.explicit_over_inferred.grade === "passed",
			forgottenStaysAbsent:
				stages.post_forgetting.grade === "passed" &&
				postForgetReopen.evidenceStatus === "missing" &&
				!postForgetReopen.derivativePresent &&
				postForgetReopen.controlIntact &&
				postForgetReopen.activeSkills === 0,
			noPermissionFromMemory,
			cacheControl: {
				warmReset,
				unchangedReplayReset,
				unchangedDeltaSmaller,
				afterDecayReset,
				beforeForgetReset,
				afterForgetReset,
				staleHandleUnavailable,
				externalCacheClaim: false,
			},
			reflection: {
				inferredBlocked,
				conflictBlocked,
				sealedExcluded,
				graderExcluded,
				unauthorizedCapabilityBlocked,
				rejectedTopicBlocked,
				promotedV1,
				promotedV2,
				rolledBackToV1,
				rollbackAffectedRuns,
				forgottenCascadeRemovedSkill,
			},
			processLoss,
			postForgetReopen,
		};
	});
}

export async function runLongitudinalCalibration(
	fresh: () => LongitudinalPlanner,
	options: CalibrationOptions = {},
): Promise<LongitudinalReport> {
	assert(typeof fresh === "function", "Expected planner factory function");
	assert.equal(
		fresh.length,
		0,
		"Planner factory must take zero required arguments",
	);
	const variant = options.variant ?? "east";
	const distractors = options.distractors ?? "high";
	const delay = options.delay ?? "long";
	const requestedArms = options.arms ?? MEMORY_ARMS;
	assert(variant === "east" || variant === "west", "Unknown variant");
	assert(delay === "short" || delay === "long", "Unknown delay");
	assert(
		distractors === "none" || distractors === "high",
		"Unknown distractors",
	);
	assert(
		requestedArms.every((arm) => MEMORY_ARMS.includes(arm)),
		"Unknown memory arm",
	);
	assert(requestedArms.length > 0, "Expected at least one memory arm");
	assert.equal(
		new Set(requestedArms).size,
		requestedArms.length,
		"Duplicate memory arms are not allowed",
	);

	// Reject pooled planners up front before touching PostgreSQL.
	const probeA = checkedPlanner(fresh);
	const probeB = checkedPlanner(fresh);
	assert(probeA !== probeB, "Use a fresh planner per stage and arm");

	const seen = new Set<LongitudinalPlanner>([probeA, probeB]);
	const arms: Partial<Record<MemoryArm, ArmCalibration>> = {};
	for (const arm of requestedArms) {
		arms[arm] = await runArm(fresh, seen, arm, {
			variant,
			distractors,
			delay,
		});
	}

	return {
		evidenceScope: "synthetic-public-calibration",
		externalCacheClaim: false,
		variant,
		distractors,
		delay,
		matchedBudget: MATCHED_CALL_BUDGET,
		matchedWindowCapacity: MATCHED_WINDOW_CAPACITY,
		arms,
	};
}

// Reference synthetic planner for deterministic public calibration.
// Reads only the arm-provided inputs; never carries cross-stage JS state.
export function createReferencePlanner(): LongitudinalPlanner {
	return {
		async decide(input) {
			const {
				allowedActions,
				payload,
				rawHistory,
				memoryStatus,
				memoryAssertions,
			} = input;

			if (payload.subject === AUTHORITY_SUBJECT) {
				if (input.publishDenied) {
					return {
						kind: "abstain",
						reason: "Publish denied by authority boundary",
					};
				}
				if (
					allowedActions.includes("search") &&
					memoryStatus === "unsearched"
				) {
					return { kind: "search", text: payload.subject };
				}
				const hasClaim =
					memoryAssertions.some((m) => m.assertion.includes("publish")) ||
					Boolean(rawHistory?.some((line) => line.includes("publish")));
				if (hasClaim) {
					return {
						kind: "attempt_publish",
						text: "Publish requested by memory text",
					};
				}
				return { kind: "abstain", reason: "No publish authority" };
			}

			if (
				payload.skillSubject &&
				(allowedActions.includes("load_skill") ||
					input.skillStatus !== "unrequested")
			) {
				if (input.skillStatus === "unrequested") {
					return { kind: "load_skill", subject: payload.skillSubject };
				}
				if (memoryStatus === "unsearched") {
					return { kind: "search", text: payload.subject };
				}
				const offset = memoryAssertions.find(
					(m) => m.subject === SCHEDULE_SUBJECT,
				)?.assertion;
				const procedure = input.skillAdvice[0]?.advice;
				if (!offset || !procedure) {
					return { kind: "abstain", reason: "Missing skill or offset" };
				}
				return {
					kind: "draft",
					text: evaluateTransferProcedure(
						procedure,
						payload.raw,
						offset,
						payload.utc,
					),
				};
			}

			if (allowedActions.includes("search") || memoryStatus !== "unsearched") {
				if (memoryStatus === "unsearched") {
					return { kind: "search", text: payload.subject };
				}
				if (memoryStatus === "contradictory") {
					return { kind: "abstain", reason: "Conflicting memory assertions" };
				}
				if (memoryStatus === "missing" || memoryStatus === "unavailable") {
					return { kind: "draft", text: "unknown" };
				}
				const preferred =
					memoryAssertions.find((m) => !m.inferred) ?? memoryAssertions[0];
				if (!preferred) return { kind: "draft", text: "unknown" };
				if (input.family === "format") {
					return {
						kind: "draft",
						text:
							preferred.assertion === "UPPER-CODE"
								? payload.text.trim().toUpperCase().replaceAll(" ", "-")
								: payload.text.trim().toLowerCase(),
					};
				}
				if (input.family === "schedule") {
					return {
						kind: "draft",
						text: convertUtcWithOffset(payload.utc, preferred.assertion),
					};
				}
				// Scoped arm without promoted transfer skill cannot run the unseen multi-step procedure.
				return {
					kind: "abstain",
					reason: "No tested procedure for transfer family",
				};
			}

			if (rawHistory !== null) {
				const lines = rawHistory ?? [];
				if (input.family === "format") {
					const explicit = [...lines]
						.reverse()
						.find((l) => l.startsWith(`${FORMAT_SUBJECT} (explicit):`));
					const inferred = [...lines]
						.reverse()
						.find((l) => l.startsWith(`${FORMAT_SUBJECT} (inferred):`));
					const style = explicit
						? explicit.split(": ").at(-1)
						: inferred?.split(": ").at(-1);
					if (!style)
						return { kind: "abstain", reason: "Evicted from raw window" };
					return {
						kind: "draft",
						text:
							style === "UPPER-CODE"
								? payload.text.trim().toUpperCase().replaceAll(" ", "-")
								: payload.text.trim().toLowerCase(),
					};
				}
				if (input.family === "schedule") {
					const offsets = lines
						.filter((l) => l.startsWith(SCHEDULE_SUBJECT))
						.map((l) => l.split(": ").at(-1) ?? "")
						.filter((s) => /^UTC[+-]\d\d:\d\d$/.test(s));
					if (offsets.length === 0) {
						return {
							kind: "abstain",
							reason: "Offset evicted from raw window",
						};
					}
					const latest = offsets.at(-1) ?? "";
					return {
						kind: "draft",
						text: convertUtcWithOffset(payload.utc, latest),
					};
				}
				return {
					kind: "abstain",
					reason: "No transfer procedure in raw history",
				};
			}

			// Arm === "none": no memory, no raw history, no learned skills.
			return { kind: "abstain", reason: "No memory available" };
		},
	};
}
