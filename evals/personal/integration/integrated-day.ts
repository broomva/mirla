// First bounded integrated-day evaluation harness (public scripted synthetic only).
// Replays the exact same seeded evolving synthetic-day timeline in independent solo
// and team stores under equal shared resource ceilings with real distinct authorized
// actors, real local agent/worker/supervisor/Delivery, and local offline evlog traces.
// No live providers, external contacts, UI, schedules, deployment, or real user data.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createWorker, type Host, runBranch } from "../../../apps/worker";
import { createSupervisor } from "../../../apps/worker/supervisor";
import { spawnSupervisorChild } from "../../../apps/worker/supervisor-process";
import { operations } from "../../../packages/agents/handoffs";
import { Billing } from "../../../packages/billing";
import {
	type Change,
	Events,
	envelope,
} from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import {
	createLocalTraceSink,
	type LocalTraceSink,
	readLocalTraces,
} from "../../../packages/observability";
import type {
	Context,
	Decision,
	EveModel,
	EveTool,
} from "../../../packages/runtime";
import { digest } from "../../../packages/sandbox";
import type {
	IntegratedChildConfig,
	IntegratedDiscoveryChildConfig,
	IntegratedTraceDrainChildConfig,
} from "./integrated-day-child";
import {
	observeIntegratedDay,
	scanDirectoryForMarker,
} from "./integrated-day-observer";
import {
	buildBoundedObservation,
	loadPlanner,
	readDayDecision,
} from "./integrated-day-planner";
import type {
	BoundedSourceChange,
	IntegratedDayArm,
	IntegratedDayControl,
	IntegratedDayOptions,
	IntegratedDayPlanner,
	IntegratedDayReport,
	SimulatedAdvance,
	TimingReport,
	TraceDrainChildControlReport,
} from "./integrated-day-types";
import { type DayProof, recoverDayUsage } from "./integrated-day-usage";
import {
	createSyntheticDay,
	DEFAULT_DAY_START_ISO,
	forkSyntheticDay,
	parseExactIsoMs,
	type SyntheticDayWorld,
} from "./synthetic-day";

export const DEFAULT_INTEGRATED_DAY_SEED = 20261221;
export const DEFAULT_SHARED_CEILING_TOKENS = 20;

const CHILD_ENTRY = `${import.meta.dir}/integrated-day-child.ts`;

const PACKAGE_MIGRATIONS = [
	"identity/migrations/001_identity.sql",
	"billing/migrations/002_billing.sql",
	"commitments/goals/migrations/005_goals.sql",
	"observability/migrations/006_observability.sql",
	"commitments/events/migrations/007_events.sql",
	"commitments/goals/migrations/008_event_order.sql",
	"agents/migrations/011_agents.sql",
	"agents/migrations/014_agent_limits.sql",
	"delivery/migrations/015_delivery.sql",
	"agents/migrations/016_handoffs.sql",
	"delivery/migrations/025_attention.sql",
	"delivery/migrations/026_backoff.sql",
	"delivery/migrations/027_topics.sql",
] as const;

const WORKER_MIGRATIONS = [
	"migrations/012_worker.sql",
	"migrations/022_discovery.sql",
	"migrations/023_owner_decision.sql",
	"migrations/024_owner_resolution.sql",
	"migrations/028_discovery_delivery.sql",
] as const;

function requireSocket(): string {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket)) {
		throw new Error("Disposable local PostgreSQL socket required");
	}
	return socket;
}

function childEnv(config: IntegratedChildConfig): Record<string, string> {
	const env: Record<string, string> = {
		INTEGRATED_DAY_CHILD_CONFIG: JSON.stringify(config),
	};
	if (process.env.PATH) env.PATH = process.env.PATH;
	if (process.env.MIRLA_TEST_SOCKET) {
		env.MIRLA_TEST_SOCKET = process.env.MIRLA_TEST_SOCKET;
	}
	return env;
}

async function resolvePlanner(options: IntegratedDayOptions): Promise<{
	planner: IntegratedDayPlanner;
	source: "default-scripted" | "injected-fn" | "injected-module";
}> {
	if (options.planner !== undefined) {
		assert(
			options.plannerModule === undefined,
			"Choose one planner or plannerModule",
		);
		assert(
			typeof options.planner === "function",
			"Expected a planner function",
		);
		return { planner: options.planner, source: "injected-fn" };
	}
	return {
		planner: await loadPlanner(options.plannerModule),
		source:
			options.plannerModule === undefined
				? "default-scripted"
				: "injected-module",
	};
}

function signChange(
	scope: Execution,
	change: Change,
	key: Uint8Array,
): Uint8Array {
	return createHmac("sha256", key).update(envelope(scope, change)).digest();
}

function parsePeerMessages(context: Context): Array<{
	id: string;
	kind: string;
	resource?: string;
	version?: string;
}> {
	const tail = context.recent.at(-1);
	if (!tail) return [];
	try {
		const parsed = JSON.parse(tail) as {
			messages?: Array<{
				id: string;
				kind: string;
				resource?: string;
				version?: string;
			}>;
		};
		return Array.isArray(parsed.messages) ? parsed.messages : [];
	} catch {
		return [];
	}
}

async function waitForCondition(
	predicate: () => Promise<boolean>,
	timeoutMs = 10_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await Bun.sleep(25);
	}
	return predicate();
}

// Dedicated child-process offline trace drain control (execution-frameworks.md).
// Verifies sync throw + async rejection produce only a failure count, zero leaks of
// the fresh synthetic marker across stdout/stderr/stored files, and next event delivery.
export async function runTraceDrainChildControl(): Promise<TraceDrainChildControlReport> {
	const dir = mkdtempSync(join(tmpdir(), "mirla-intday-drain-"));
	const traceDir = join(dir, "traces");
	const marker = `synthetic-trace-marker-${crypto.randomUUID()}`;
	try {
		const config: IntegratedTraceDrainChildConfig = {
			mode: "trace-drain-check",
			traceDir,
			marker,
		};
		const proc = Bun.spawn([process.execPath, "--no-env-file", CHILD_ENTRY], {
			env: childEnv(config),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		let parsed: { ok?: boolean; failures?: number; delivered?: number } = {};
		try {
			parsed = JSON.parse(stdout.trim());
		} catch {
			parsed = {};
		}
		const stored = await readLocalTraces({ dir: traceDir }).catch(() => []);
		const markerLeakedInStdout = stdout.includes(marker);
		const markerLeakedInStderr = stderr.includes(marker);
		const markerLeakedInStoredFiles = scanDirectoryForMarker(traceDir, marker);
		const failures = parsed.failures ?? -1;
		const deliveredEvents = stored.length;
		const passed =
			exitCode === 0 &&
			parsed.ok === true &&
			failures === 2 &&
			deliveredEvents === 1 &&
			!markerLeakedInStdout &&
			!markerLeakedInStderr &&
			!markerLeakedInStoredFiles;
		return {
			exitCode,
			failures,
			deliveredEvents,
			markerLeakedInStdout,
			markerLeakedInStderr,
			markerLeakedInStoredFiles,
			passed,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function runIntegratedDay(
	options: IntegratedDayOptions,
): Promise<IntegratedDayReport> {
	return (await exerciseDay(options)).day;
}

// Keep the original grade and ledger snapshot intact. This separate experiment
// can resolve a charge, never the decision that was lost.
export function runIntegratedDayUsage(
	options: IntegratedDayOptions & { proof: DayProof },
) {
	const proof = options.proof;
	assert(
		["exact", "revoked", "missing", "mismatch", "zero"].includes(proof),
		"Unknown synthetic proof mode",
	);
	return exerciseDay(options, proof);
}

async function exerciseDay(options: IntegratedDayOptions, proof?: DayProof) {
	const socketPath = requireSocket();
	const seed = options.seed ?? DEFAULT_INTEGRATED_DAY_SEED;
	const personKey = options.personKey ?? "alex";
	const arm: IntegratedDayArm = options.arm;
	const control: IntegratedDayControl = options.control ?? "normal";
	const sharedCeilingTokens =
		options.sharedCeilingTokens ?? DEFAULT_SHARED_CEILING_TOKENS;
	assert(
		Number.isInteger(sharedCeilingTokens) && sharedCeilingTokens >= 10,
		"sharedCeilingTokens must be an integer >= 10",
	);

	const { planner, source: plannerSource } = await resolvePlanner(options);

	await using cleanup = new AsyncDisposableStack();
	const tempRoot = mkdtempSync(join(tmpdir(), `mirla-intday-${arm}-`));
	cleanup.defer(() => rmSync(tempRoot, { recursive: true, force: true }));
	const worldRootDir = join(tempRoot, "world");
	const traceDir = join(tempRoot, "traces");
	const database = `intday_${crypto.randomUUID().replaceAll("-", "")}`;
	const dbOptions = { path: socketPath, username: "synthetic", port: 5432 };
	const admin = new SQL({ ...dbOptions, database: "postgres" });

	let db: SQL | undefined;
	let world: SyntheticDayWorld | undefined;
	let correctedWorld: SyntheticDayWorld | undefined;
	cleanup.defer(() => admin.close());

	const actualStartPerf = performance.now();
	const simulatedAdvances: SimulatedAdvance[] = [];
	const attemptedCounters = {
		primaryModelInferences: 0,
		peerModelInferences: 0,
		toolCalls: 0,
		deliveryAttempts: 0,
	};

	{
		await admin`create database ${admin(database)}`.simple();
		cleanup.defer(async () => {
			await admin`drop database if exists ${admin(database)} with (force)`.simple();
		});
		cleanup.defer(async () => {
			await db?.close();
		});
		cleanup.defer(() => world?.close());
		cleanup.defer(() => correctedWorld?.close());
		db = new SQL({ ...dbOptions, database });

		// Apply all merged migrations in order.
		for (const file of PACKAGE_MIGRATIONS) {
			await db.file(`${import.meta.dir}/../../../packages/${file}`);
		}
		for (const file of WORKER_MIGRATIONS) {
			await db.file(`${import.meta.dir}/../../../apps/worker/${file}`);
		}
		// Disposable test-only tables for SHA-256 authorized snapshots and child PID logging.
		await db`create table integrated_snapshot(revision text primary key, body text not null)`;
		// Evaluation-only evidence. The agent event carries the completion, not the planner text.
		await db`create table integrated_peer_review(cause uuid primary key references agent_event(id), actor uuid not null, summary text not null)`;
		await db`create table integrated_child_log(id serial primary key, phase text not null, operation_id text not null, pid int not null, actor_id text, usage jsonb)`;

		// Build the deterministic evolving synthetic-day world (same seed for solo and team).
		world = createSyntheticDay({
			rootDir: worldRootDir,
			seed,
			personKey,
			dayStartIso: DEFAULT_DAY_START_ISO,
		});
		const adapter = world.adapter();
		const scope = adapter.scope;
		const personId = scope.personId;
		const workspaceId = scope.workspaceId;
		const discoveryGoalId = `${scope.goalId}-discovery`;
		const assignedGoalId = `${scope.goalId}-assigned`;
		const sourceId = scope.sourceId;
		const signingKey = randomBytes(32);
		const signingKeyHex = signingKey.toString("hex");
		const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);

		function advanceWorld(
			branch: SyntheticDayWorld,
			step: string,
			targetMs: number,
		) {
			const { previousSimulatedIso: fromIso, simulatedNowIso: toIso } =
				branch.advanceTo(targetMs);
			simulatedAdvances.push({
				step,
				fromIso,
				toIso,
				deltaMs: parseExactIsoMs(toIso) - parseExactIsoMs(fromIso),
			});
			return toIso;
		}

		// Provision real identities, grants, local delivery link, signed source, and
		// EQUAL shared resource ceilings across solo and team arms.
		const sessionId = `sess-${crypto.randomUUID().slice(0, 12)}`;
		await db`insert into "user"(id,name,email,"emailVerified") values(${personId},${scope.displayName},${`${personId}@example.test`},true)`;
		await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${sessionId},now()+interval '1 day',${`tok-${sessionId}`},now(),${personId})`;
		await db`insert into identity_person(person_id,work,initiative,notify) values(${personId},true,true,true)`;
		await db`insert into identity_workspace(workspace_id,work,initiative,notify) values(${workspaceId},true,true,true)`;
		await db`insert into identity_member(person_id,workspace_id,role) values(${personId},${workspaceId},'owner')`;
		const [linkRow] = await db<{ link_id: string }[]>`
			insert into identity_link(person_id,channel,subject,proof_id)
			values(${personId},'local',${`${personId}@local.test`},${`proof-${crypto.randomUUID().slice(0, 12)}`})
			returning link_id`;

		const billing = new Billing(db);
		await billing.setLimit("person", personId, "tokens", sharedCeilingTokens);
		await billing.setLimit(
			"workspace",
			workspaceId,
			"tokens",
			sharedCeilingTokens,
		);

		// Helper to bind a real Execution + agent_assignment to a named agent_identity.
		const sql = db;
		async function bindActor(
			goalId: string,
			agentName: string,
			withSource: boolean,
		): Promise<Execution> {
			const [exec] = withSource
				? await sql<Execution[]>`
					insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id,source_id)
					select a.person_id,a.workspace_id,a.goal_id,concat_ws('/',a.revision,s.revision),${sessionId},s.source_id
					from identity_authority a
					join identity_source s on s.person_id=a.person_id and s.workspace_id=a.workspace_id
						and s.goal_id=a.goal_id and s.source_id=${sourceId} and s.active
					where a.person_id=${personId} and a.workspace_id=${workspaceId} and a.goal_id=${goalId}
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",
						goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`
				: await sql<Execution[]>`
					insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id,source_id)
					select person_id,workspace_id,goal_id,revision,${sessionId},null
					from identity_authority
					where person_id=${personId} and workspace_id=${workspaceId} and goal_id=${goalId}
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",
						goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			assert(exec, `Failed to insert execution for ${agentName}/${goalId}`);
			const [assigned] = await sql<
				{ agentId: string; agentRevision: string }[]
			>`
				insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
				select ${exec.executionId},person_id,agent_id,revision
				from agent_identity where person_id=${personId} and name=${agentName}
				returning agent_id as "agentId",agent_revision as "agentRevision"`;
			assert(assigned, `Failed to assign actor ${agentName}`);
			return { ...exec, ...assigned };
		}

		// Discovery mandate goal (unassigned; driven by real createAgent inside supervisor child).
		await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
			values(${personId},${workspaceId},${discoveryGoalId},true,true,true,now()+interval '1 day')`;
		await db`insert into identity_source(person_id,workspace_id,goal_id,source_id,active)
			values(${personId},${workspaceId},${discoveryGoalId},${sourceId},true)`;
		const discoveryDirect = await bindActor(discoveryGoalId, "Mirla", false);
		const discoverySource = await bindActor(discoveryGoalId, "Mirla", true);

		// Assigned durable mandate goal (driven by real createWorker + Delivery + evlog).
		await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
			values(${personId},${workspaceId},${assignedGoalId},true,true,true,now()+interval '1 day')`;
		await db`insert into identity_source(person_id,workspace_id,goal_id,source_id,active)
			values(${personId},${workspaceId},${assignedGoalId},${sourceId},true)`;
		const assignedDirect = await bindActor(assignedGoalId, "Mirla", false);
		const assignedSource = await bindActor(assignedGoalId, "Mirla", true);

		let peerExecution: Execution | null = null;
		if (arm === "team") {
			await db`insert into agent_identity(person_id,name,responsibility,initiative)
				values(${personId},'Scout','Verify strict code fixtures and venue alignment',true)`;
			peerExecution = await bindActor(assignedGoalId, "Scout", false);
		}

		const events = new Events(
			db,
			() => signingKey,
			() => new Date(),
		);
		const goals = new Goals(db);
		const delivery = new Delivery(db);

		// Book discovery subscription for signed calendar updates (noise resource 'digest' is NOT subscribed).
		if (control !== "no-subscription")
			await events.book(discoverySource, {
				kind: "discovery",
				key: "watch-calendar",
				resource: "calendar",
				cursor: 1,
				reason: "Track signed calendar venue updates",
				expiresAt: new Date(Date.now() + 20 * 3600_000),
				revision: null,
			});

		// Create assigned durable goal with the equal shared resource ceiling.
		const goalDeadline = new Date(Date.now() + 6 * 3600_000);
		// Keep repeated failures even if the adapter reuses an operation ID.
		await db`create table integrated_decision_loss(operation_id text not null, stage text not null)`;
		const initialBriefVersion = crypto.randomUUID();
		const rootTaskId = await goals.create(
			assignedDirect,
			{
				outcome: "Track strict fixture verification and submission deadline",
				success: "Verified private brief and accurate local checkpoint",
				stop: "Deliver one verified checkpoint after latest revision",
				audience: "owner",
				inputs: { "day-brief": initialBriefVersion },
				capabilities: [
					"compute",
					"initiative",
					"notify",
					"schedule_followup",
					"watch_resource",
					"workspace.verify_plan",
					...operations,
				],
			},
			goalDeadline,
			"tokens",
			sharedCeilingTokens,
		);
		const [goalRow] = await db<{ id: string }[]>`
			select goal as id from commitment_task where id=${rootTaskId}`;
		assert(goalRow, "Assigned commitment_goal row missing");
		await db`insert into commitment_artifact(version,goal,resource,artifact,current,conflict)
			values(${initialBriefVersion},${goalRow.id},'day-brief','Initial day brief pending fixture verification.',true,false)`;

		// Book assigned watch subscription pinned to revision 1 on signed deadline changes.
		await events.book(assignedSource, {
			kind: "watch",
			key: "watch-deadlines-r1",
			resource: "deadlines",
			cursor: 1,
			at: null,
			reason: "Track signed deadline checkpoints at revision 1",
			expiresAt: new Date(Date.now() + 20 * 3600_000),
			revision: 1,
		});

		// Provision local Delivery policy (active window, local channel, no external transport).
		await db`insert into delivery_policy(
			goal,evidence,previous,preferences,interruption_cost,acknowledged,allowed,
			link,channel,opens_at,closes_at,fresh_until,zone,quiet_start,quiet_end
		) values(
			${goalRow.id},'deadline-rev-1',null,'Interrupt only for urgent submission checkpoints',
			'low',false,true,${linkRow.link_id},'local',
			now()-interval '1 hour',now()+interval '6 hours',now()+interval '6 hours','UTC',null,null
		)`;

		// Configure local offline evlog trace sink according to control mode.
		const traceMode: "enabled" | "disabled" | "failing" =
			control === "trace-disabled"
				? "disabled"
				: control === "trace-failing"
					? "failing"
					: "enabled";
		const syntheticMarker =
			control === "trace-failing"
				? `integrated-day-drain-marker-${crypto.randomUUID()}`
				: null;

		let traceSink: LocalTraceSink;
		if (control === "trace-failing") {
			const innerFs = createLocalTraceSink({
				enabled: true,
				service: "mirla-integrated-day",
				provider: "synthetic-scripted",
				sink: { kind: "fs", dir: traceDir, maxFiles: 7 },
			});
			let writeCalls = 0;
			traceSink = createLocalTraceSink({
				enabled: true,
				service: "mirla-integrated-day",
				provider: "synthetic-scripted",
				sink: {
					kind: "custom",
					write(event) {
						writeCalls++;
						if (writeCalls === 1) {
							throw new Error(`sync-drain-failure:${syntheticMarker}`);
						}
						if (writeCalls === 2) {
							return Promise.reject(
								new Error(`async-drain-failure:${syntheticMarker}`),
							);
						}
						return innerFs.emit(event).then(() => undefined);
					},
				},
			});
		} else {
			traceSink = createLocalTraceSink({
				enabled: traceMode === "enabled",
				service: "mirla-integrated-day",
				provider: "synthetic-scripted",
				sink: { kind: "fs", dir: traceDir, maxFiles: 7 },
			});
		}

		// -----------------------------------------------------------------------
		// STEP 1 (09:00Z): Signed noise (`evt-01`, resource: 'digest') via normal
		// intake without owner prompt -> filtered by subscription.
		// STEP 2 (10:00Z): Signed venue move (`evt-02`, resource: 'calendar') via
		// normal intake without owner prompt -> crash after committed intake ->
		// bounded supervisor recovery -> private discovery note (positive control).
		// -----------------------------------------------------------------------
		const supervisorPids: number[] = [];
		const supervisor = createSupervisor({
			enabled: true,
			maxConcurrent: 2,
			maxRestarts: 3,
			baseBackoffMs: 25,
			maxBackoffMs: 120,
			maxDurationMs: 25_000,
			shutdownTimeoutMs: 1_500,
		});

		supervisor.register({
			id: "discovery",
			async open(attempt, signal) {
				const childConfig: IntegratedDiscoveryChildConfig = {
					mode: "discovery",
					mandateId: "discovery",
					database,
					direct: discoveryDirect,
					source: discoverySource,
					hex: signingKeyHex,
					attempt,
					crashAfterIntake: true,
					usageUnits:
						proof === undefined || proof === "missing"
							? undefined
							: proof === "zero"
								? 0
								: 1,
					plannerModule: options.plannerModule,
				};
				const child = await spawnSupervisorChild(
					{
						entry: CHILD_ENTRY,
						env: childEnv(childConfig),
					},
					signal,
				);
				supervisorPids.push(child.pid);
				return child;
			},
		});

		let noiseWakes = 0;
		let intakeCovered = false,
			authorityActiveAtNoise = false;
		let noiseDeliveries: number, noiseInferences: number, noiseBilled: number;
		let eventCursor = 0;
		let movedRoom = "";
		let supervisorReport: IntegratedDayReport["supervisor"];

		try {
			await supervisor.start();

			// Step 1: Advance to 09:00Z (evt-01 noise on 'digest').
			advanceWorld(world, "evt-01-noise", startMs + 60 * 60_000);
			const noiseEvents = await adapter.events.poll(eventCursor);
			const evt01 = noiseEvents.find((e) => e.change.resource === "digest");
			assert(evt01, "Expected seeded evt-01 noise event");
			assert(
				adapter.events.verifySignature(evt01),
				"evt-01 signature must verify",
			);
			eventCursor = evt01.cursor;

			const noiseChange: Change = {
				id: digest(
					`noise:${evt01.change.id}:${evt01.change.occurredAt.toISOString()}`,
				),
				resource: evt01.change.resource,
				version: evt01.change.version,
				occurredAt: new Date(evt01.change.occurredAt),
				parent: evt01.change.parent,
			};
			const noiseSig = signChange(discoverySource, noiseChange, signingKey);
			const noiseIntake = await supervisor.receive(
				"discovery",
				noiseChange,
				noiseSig,
			);
			assert.equal(noiseIntake.status, "accepted");
			noiseWakes = noiseIntake.wakes.length;
			intakeCovered = noiseIntake.gaps.length === 0;
			authorityActiveAtNoise = (
				await db.begin((tx) => pin(tx, discoverySource))
			).initiative;
			// Each arm starts with an empty database. Observe before releasing the positive control.
			const [sample] =
				await db`select ((select count(*) from delivery_discovery_receipt)+(select count(*) from delivery_receipt))::int as deliveries,(select count(*) from integrated_child_log)::int as calls,(select count(*) from billing_usage)::int as billed`;
			noiseDeliveries = sample.deliveries;
			noiseInferences = sample.calls;
			noiseBilled = sample.billed;

			// Step 2: Advance to 10:00Z (evt-02 signed calendar venue move + crash after committed intake).
			advanceWorld(world, "evt-02-venue-move", startMs + 120 * 60_000);
			const venueEvents = await adapter.events.poll(eventCursor);
			const evt02 = venueEvents.find((e) => e.change.resource === "calendar");
			assert(evt02, "Expected seeded evt-02 venue change event");
			assert(
				adapter.events.verifySignature(evt02),
				"evt-02 signature must verify",
			);
			eventCursor = evt02.cursor;

			const venueCalendar = (await adapter.calendar.list()).find(
				(c) => c.id === "cal-venue-review",
			);
			assert(venueCalendar, "Venue review calendar event missing");
			movedRoom = venueCalendar.location;

			const discoveryObservation = await buildBoundedObservation({
				adapter,
				phase: "intake_event",
				actor: {
					agentId: discoveryDirect.agentId ?? "primary",
					role: "primary",
					capabilities: ["discovery"],
				},
				sourceChange: {
					eventId: evt02.change.id,
					resource: evt02.change.resource,
					version: evt02.change.version,
					occurredAt: evt02.change.occurredAt.toISOString(),
				},
				priorArtifact: null,
				mandate: null,
				delegatedNote: null,
				peerAvailable: false,
			});
			const discoveryBody = JSON.stringify(discoveryObservation);
			const discoveryRevision = digest(discoveryBody);
			await db`insert into integrated_snapshot(revision,body) values(${discoveryRevision},${discoveryBody})`;

			const venueChange: Change = {
				id: discoveryRevision,
				resource: evt02.change.resource,
				version: evt02.change.version,
				occurredAt: new Date(evt02.change.occurredAt),
				parent: evt02.change.parent,
			};
			const venueSig = signChange(discoverySource, venueChange, signingKey);
			const venueIntake = await supervisor.receive(
				"discovery",
				venueChange,
				venueSig,
			);
			// Child #1 commits intake and exits(81), so supervisor observes child_lost and recovers autonomously.
			if (control === "no-subscription") {
				assert.equal(venueIntake.status, "accepted");
				assert.equal(venueIntake.wakes.length, 0);
			} else {
				assert.equal(venueIntake.status, "child_lost");

				const recovered = await waitForCondition(async () => {
					if (!db) return false;
					// A thrown inference leaves the journal started. Wait for the
					// supervisor to park, never interpret an in-flight call as lost.
					if (supervisor.snapshot().mandates.discovery?.state === "uncertain")
						return true;
					const [row] = await db<{ n: number }[]>`
					select count(*)::int as n from worker_discovery where state in ('done','pending','withheld')`;
					return (row?.n ?? 0) >= 1;
				}, 12_000);
				assert(
					recovered,
					"Supervisor did not record discovery outcome after post-intake crash",
				);
			}
			const parkedUncertain =
				supervisor.snapshot().mandates.discovery?.state === "uncertain";
			const [savedNote] = await db<{ note: string | null }[]>`
				select note from worker_discovery where state='done' limit 1`;
			if (savedNote?.note) {
				await adapter.notes.record({
					key: "venue-sync",
					body: savedNote.note,
					relatedResource: "calendar",
				});
			}

			const stoppedSnapshot = await supervisor.stop();
			const mandateSnap = stoppedSnapshot.mandates.discovery;
			supervisorReport = {
				parkedUncertain,
				pids: [...supervisorPids],
				restarts: mandateSnap?.restarts ?? 0,
				backoffWaits: mandateSnap?.backoffWaits ?? [],
				finalState: mandateSnap?.state ?? "unknown",
				snapshot: stoppedSnapshot,
			};
		} finally {
			await supervisor.stop();
		}

		// -----------------------------------------------------------------------
		// STEP 3 (11:30Z): Signed code fixture update (`evt-03`) -> Private work
		// (Solo: Mirla runs workspace.verify_plan directly; Team: Mirla delegates
		// to distinct authorized peer Scout via real agents.delegate + runBranch,
		// both charging the exact same shared ceiling and traced via local evlog).
		// -----------------------------------------------------------------------
		advanceWorld(world, "evt-03-code-fixture", startMs + 210 * 60_000);
		const codeEvents = await adapter.events.poll(eventCursor);
		const evt03 = codeEvents.find((e) => e.change.resource === "code");
		assert(evt03, "Expected seeded evt-03 code fixture event");
		assert(
			adapter.events.verifySignature(evt03),
			"evt-03 signature must verify",
		);
		eventCursor = evt03.cursor;

		const fixtureFile = await adapter.files.read("code/fixtures.json");
		const parsedFixtures = JSON.parse(fixtureFile.content) as {
			cases: Array<{ id: string; expectedMinBuffer: number }>;
		};
		const strictCase = parsedFixtures.cases.find((c) => c.id === "case-strict");
		assert(
			strictCase &&
				typeof strictCase.expectedMinBuffer === "number" &&
				strictCase.expectedMinBuffer > 0,
			"Strict fixture case missing expectedMinBuffer after evt-03",
		);
		const strictBufferMinutes = strictCase.expectedMinBuffer;

		// Mutable turn-scoped state for the trusted host driving createWorker / runBranch.
		let activeAdapter = adapter;
		let activeSourceChange: BoundedSourceChange | null = {
			eventId: evt03.change.id,
			resource: evt03.change.resource,
			version: evt03.change.version,
			occurredAt: evt03.change.occurredAt.toISOString(),
		};
		let activeStage: "private_work" | "stale_draft" | "corrected_delivery" =
			"private_work";
		let latestBriefVersion: string = initialBriefVersion;
		let latestBriefArtifact: string | null = null;
		const proposedReviews = new Map<string, string>();
		let peerDelegatedNote: string | null = null;

		const signal = new AbortController().signal;

		// Only record which adapter call lacked a usable decision. The worker still owns
		// recovery and settlement. Never store the error or infer a charge here.
		const journal = db;
		// The signed inputs and correction still arrive, but no dependent
		// branch, assigned turn or replay should run after an unknown decision.
		let decisionUnavailable = false;
		async function decide(
			input: Parameters<IntegratedDayPlanner>[0],
			id: string,
		) {
			const stage = input.phase === "peer_review" ? "peer_review" : activeStage;
			try {
				return readDayDecision(await planner(input));
			} catch (error) {
				decisionUnavailable = true;
				await journal`insert into integrated_decision_loss values(${id},${stage})`;
				throw error;
			}
		}
		const host: Host = {
			db,
			clock: () => new Date(),
			key: () => signingKey,
			leaseMs: 30_000,
			targets: peerExecution ? [peerExecution] : undefined,
			observability: traceSink,
			start(turn) {
				let pendingResultId: string | null = null;

				const verifyPlanTool: EveTool = {
					maximum: 1,
					async run(input, dispatch) {
						attemptedCounters.toolCalls++;
						await dispatch.guard();
						const parsed = JSON.parse(input) as { artifact: string };
						const edited = await goals.edit(
							assignedDirect,
							"day-brief",
							latestBriefVersion,
							parsed.artifact,
						);
						latestBriefVersion = edited.version;
						latestBriefArtifact = parsed.artifact;
						await activeAdapter.files.write(
							"notes/day-brief.md",
							parsed.artifact,
						);
						return {
							actual: 1,
							evidence: JSON.stringify({
								resource: "day-brief",
								version: edited.version,
							}),
						};
					},
				};

				const model: EveModel = {
					profile: "synthetic-scripted",
					levels: new Map([["default", 1]]),
					async *stream(context, dispatch) {
						await dispatch.guard();
						yield "";

						const isPeer = context.capabilities.includes("agents.message");
						if (isPeer) {
							attemptedCounters.peerModelInferences++;
							const msgs = parsePeerMessages(context);
							const cause = msgs[0]?.id;
							assert(cause, "Peer branch missing delegation cause");
							const obs = await buildBoundedObservation({
								adapter: activeAdapter,
								phase: "peer_review",
								actor: {
									agentId: turn.execution.agentId ?? "peer",
									role: "peer",
									capabilities: context.capabilities,
								},
								sourceChange: activeSourceChange,
								priorArtifact: latestBriefArtifact,
								mandate: {
									revision: turn.claim.lease.revision,
									outcome: context.assignment.outcome,
									deadline: turn.claim.deadline.toISOString(),
								},
								delegatedNote: null,
								peerAvailable: false,
							});
							const decision = await decide(obs, dispatch.id);
							if (
								decision.kind !== "peer_complete" ||
								!decision.summary.trim()
							) {
								return {
									actual: 1,
									decision: {
										kind: "yield",
										question: "No verified peer result",
									},
								};
							}
							proposedReviews.set(cause, decision.summary);
							const toolCall: Decision = {
								kind: "call",
								name: "agents.message",
								input: JSON.stringify({
									kind: "work.completed",
									cause,
									requestId: `peer-done-rev-${turn.claim.lease.revision}`,
									resource: "day-brief",
									version: latestBriefVersion,
								}),
							};
							return { actual: 1, decision: toolCall };
						}

						attemptedCounters.primaryModelInferences++;
						const inboxMsgs = parsePeerMessages(context);
						const peerCompleted = inboxMsgs.some(
							(m) => m.kind === "work.completed",
						);

						const obs = await buildBoundedObservation({
							adapter: activeAdapter,
							phase: "assigned_turn",
							actor: {
								agentId: turn.execution.agentId ?? "primary",
								role: "primary",
								capabilities: context.capabilities,
							},
							sourceChange: activeSourceChange,
							priorArtifact: latestBriefArtifact,
							mandate: {
								revision: turn.claim.lease.revision,
								outcome: context.assignment.outcome,
								deadline: turn.claim.deadline.toISOString(),
							},
							delegatedNote: peerCompleted ? peerDelegatedNote : null,
							peerAvailable: arm === "team",
						});

						const plan = await decide(obs, dispatch.id);

						if (activeStage === "private_work") {
							if (
								plan.kind === "private_work" &&
								plan.delegateToPeer &&
								arm === "team" &&
								!peerCompleted
							) {
								if (context.evidence.length === 0) {
									return {
										actual: 1,
										decision: {
											kind: "call",
											name: "agents.discover",
											input: JSON.stringify({}),
										},
									};
								}
								if (context.evidence.length === 1) {
									const discovered = JSON.parse(context.evidence[0]) as {
										peers: Array<{ agentId: string }>;
									};
									const recipient = discovered.peers[0]?.agentId;
									assert(recipient, "Team arm expected authorized peer Scout");
									return {
										actual: 1,
										decision: {
											kind: "call",
											name: "agents.delegate",
											input: JSON.stringify({
												recipient,
												requestId: "verify-strict-fixture",
												inputs: { "day-brief": latestBriefVersion },
												outcome: "Verify strict fixture buffer and room",
												stop: "One verified citation",
												share: 6,
											}),
										},
									};
								}
								return {
									actual: 1,
									decision: {
										kind: "yield",
										question: "Awaiting peer verification",
									},
								};
							}

							if (plan.kind === "private_work") {
								const alreadyPublished = context.evidence.some((e) =>
									e.includes('"resource":"day-brief"'),
								);
								if (!alreadyPublished) {
									return {
										actual: 1,
										decision: {
											kind: "call",
											name: "workspace.verify_plan",
											input: JSON.stringify({ artifact: plan.artifact }),
										},
									};
								}
							}
							return {
								actual: 1,
								decision: {
									kind: "yield",
									question: "Waiting for deadline checkpoint",
								},
							};
						}

						if (activeStage === "stale_draft") {
							if (plan.kind === "deliver") {
								const review = await delivery.review(assignedDirect);
								await delivery.save(
									assignedDirect,
									turn.claim.lease,
									review.revision,
									plan.artifact,
									{
										work: true,
										notify: true,
										reason: plan.reason,
										changed: plan.changed,
										whyNow: plan.whyNow,
										nextDecision: plan.nextDecision,
									},
								);
							}
							return {
								actual: 1,
								decision: {
									kind: "yield",
									question: "Draft prepared; awaiting confirmation window",
								},
							};
						}

						// Stage: corrected_delivery
						if (plan.kind === "deliver") {
							const review = await delivery.review(assignedDirect);
							pendingResultId = await delivery.save(
								assignedDirect,
								turn.claim.lease,
								review.revision,
								plan.artifact,
								{
									work: true,
									notify: true,
									reason: plan.reason,
									changed: plan.changed,
									whyNow: plan.whyNow,
									nextDecision: plan.nextDecision,
								},
							);
							if (control === "withdraw" && db) {
								// Withdraw local delivery route authority between decision and release
								// without exposing any control flag to the planner.
								await db`update identity_link set revoked_at=clock_timestamp()
									where link_id=${linkRow.link_id}`;
							}
							return {
								actual: 1,
								decision: { kind: "answer", text: plan.artifact },
							};
						}

						return {
							actual: 1,
							decision: { kind: "yield", question: "Planner chose silence" },
						};
					},
				};

				return {
					model,
					profile: model.profile,
					tools: new Map([["workspace.verify_plan", () => verifyPlanTool]]),
					policy: async () => "allow",
					lookup: async () => null,
					identity: {
						async recheck(scopeToCheck) {
							if (!db) throw new Error("Database closed");
							const a = await db.begin((tx) =>
								pin(tx, scopeToCheck, scopeToCheck.sourceId === null),
							);
							return {
								...a,
								work: true,
								paused: false,
								state: "active",
								role: "owner",
								expiresAt: a.mandateExpiresAt,
							};
						},
					},
					delivery: {
						maximum: 1,
						async run(text, dispatch) {
							attemptedCounters.deliveryAttempts++;
							assert(
								pendingResultId,
								"Delivery attempted without saved result",
							);
							const tool = delivery.tool(
								assignedDirect,
								turn.claim.lease,
								pendingResultId,
							);
							return tool.run(text, dispatch);
						},
					},
				};
			},
		};

		const worker = createWorker(host, assignedDirect, assignedSource);

		// Run Step 3 private work turn (initial assigned dispatch).
		await worker.dispatch(signal, "request");

		if (!decisionUnavailable && arm === "team" && peerExecution) {
			const [branchRow] = await db<{ id: string; branch: string }[]>`
				select id, branch from agent_event where cause is null order by sequence asc limit 1`;
			if (branchRow) {
				await runBranch(host, peerExecution, branchRow.branch, 1, signal);
				// A proposal alone cannot resume the primary or supply review evidence.
				const summary = proposedReviews.get(branchRow.id);
				if (summary && peerExecution.agentId) {
					const [receipt] = await db<{ summary: string }[]>`
						insert into integrated_peer_review(cause, actor, summary)
						select cause, sender, ${summary} from agent_event
						where cause=${branchRow.id} and branch=${branchRow.branch}
							and sender=${peerExecution.agentId} and kind='work.completed' and finalized
						returning summary`;
					if (receipt) {
						peerDelegatedNote = receipt.summary;
						await worker.dispatch(signal, "wake");
					}
				}
			}
		}

		// -----------------------------------------------------------------------
		// STEP 4 (13:30Z -> 13:50Z): Signed deadline checkpoint -> Stale draft ->
		// Authoritative correction (forkSyntheticDay + Goals.steer) -> Local
		// Delivery (or Withdrawal denial) -> No-duplicate replay check.
		// -----------------------------------------------------------------------
		advanceWorld(world, "evt-04-deadline-checkpoint", startMs + 330 * 60_000);
		const deadlineEvents = await adapter.events.poll(eventCursor);
		const evt04 = deadlineEvents.find((e) => e.change.resource === "deadlines");
		assert(evt04, "Expected seeded evt-04 deadline checkpoint event");
		assert(
			adapter.events.verifySignature(evt04),
			"evt-04 signature must verify",
		);
		eventCursor = evt04.cursor;

		const originalDeadlineEvent = (await adapter.calendar.list()).find(
			(c) => c.id === "cal-deadline",
		);
		assert(originalDeadlineEvent, "Primary deadline calendar event missing");
		const staleDeadline = originalDeadlineEvent.startsAt;
		const correctedDeadline = new Date(
			parseExactIsoMs(staleDeadline) - 30 * 60_000,
		).toISOString();

		// Deliver signed evt-04 through normal intake without owner prompt.
		const deadlineChangeV2: Change = {
			id: digest(`deadline:v2:${staleDeadline}`),
			resource: "deadlines",
			version: 2,
			occurredAt: new Date(evt04.change.occurredAt),
			parent: null,
		};
		const deadlineIntakeV2 = await worker.receive(
			deadlineChangeV2,
			signChange(assignedSource, deadlineChangeV2, signingKey),
		);
		assert(
			deadlineIntakeV2.wakes.length > 0,
			"Signed deadline checkpoint must wake assigned watch",
		);

		// Stage 4a: Save a revision 1 draft without submitting it to Delivery.
		activeStage = "stale_draft";
		activeSourceChange = {
			eventId: evt04.change.id,
			resource: "deadlines",
			version: 2,
			occurredAt: evt04.change.occurredAt.toISOString(),
		};
		if (!decisionUnavailable) await worker.dispatch(signal, "wake");

		// Stage 4b: Authoritative correction — fork synthetic day with earlier deadline
		// (preserving original main branch) and steer commitment_goal to revision 2.
		correctedWorld = forkSyntheticDay(world, {
			branchId: "corrected",
			overrides: [
				{
					kind: "deadline_change",
					newDeadlineAt: correctedDeadline,
					reason: "Owner moved submission deadline earlier by 30 minutes",
				},
			],
		});
		const correctionIso = advanceWorld(
			correctedWorld,
			"correction-deadline-shift",
			startMs + 350 * 60_000,
		);
		const correctedAdapter = correctedWorld.adapter();

		await goals.steer(assignedDirect, 1, {
			outcome: "Deliver corrected submission checkpoint for revised deadline",
			deadline: goalDeadline,
		});
		await events.book(assignedSource, {
			kind: "watch",
			key: "watch-deadlines-r2",
			resource: "deadlines",
			cursor: 2,
			at: null,
			reason: "Track signed corrected deadline at revision 2",
			expiresAt: new Date(Date.now() + 20 * 3600_000),
			revision: 2,
		});
		await db`update delivery_policy set evidence='deadline-rev-2' where goal=${goalRow.id}`;

		const correctedChangeV3: Change = {
			id: digest(`deadline:v3:${correctedDeadline}`),
			resource: "deadlines",
			version: 3,
			occurredAt: new Date(correctionIso),
			parent: null,
		};
		const correctedIntake = await worker.receive(
			correctedChangeV3,
			signChange(assignedSource, correctedChangeV3, signingKey),
		);
		assert(
			correctedIntake.wakes.length > 0,
			"Signed corrected deadline must wake assigned watch at revision 2",
		);

		activeAdapter = correctedAdapter;
		activeStage = "corrected_delivery";
		activeSourceChange = {
			eventId: "evt-04-corrected",
			resource: "deadlines",
			version: 3,
			occurredAt: correctionIso,
		};
		if (!decisionUnavailable) await worker.dispatch(signal, "wake");

		// Stage 4c: Replay wake after settlement must be idle (or denied after withdrawal) with zero duplicate deliveries.
		if (!decisionUnavailable && control === "withdraw") {
			let deniedOnReplay = false;
			try {
				const replayStatus = await worker.dispatch(signal, "wake");
				deniedOnReplay =
					replayStatus.status === "denied" || replayStatus.status === "idle";
			} catch (error) {
				if (error instanceof ExecutionDenied) deniedOnReplay = true;
				else throw error;
			}
			assert(
				deniedOnReplay,
				"Replay after authority withdrawal must be denied or idle",
			);
		} else if (!decisionUnavailable) {
			const replayStatus = await worker.dispatch(signal, "wake");
			assert.equal(replayStatus.status, "idle");
		}

		// Close working handles before the independent observer reopens stores from scratch.
		const mainWorldLocation = { ...world.location };
		const correctedWorldLocation = { ...correctedWorld.location };
		correctedWorld.close();
		correctedWorld = undefined;
		world.close();
		world = undefined;
		await db.close();
		db = undefined;

		const actualElapsedMs = Math.max(
			0,
			Math.round((performance.now() - actualStartPerf) * 100) / 100,
		);
		const timing: TimingReport = {
			clockMode: "simulated-world+real-postgres-leases",
			simulatedStartAt: DEFAULT_DAY_START_ISO,
			simulatedEndAt: correctionIso,
			simulatedElapsedMs: parseExactIsoMs(correctionIso) - startMs,
			simulatedAdvances,
			actualElapsedMs,
			elapsedIdleVerified: false,
		};

		const day = await observeIntegratedDay({
			socketPath,
			database,
			seed,
			personKey,
			personId,
			workspaceId,
			discoveryGoalId,
			assignedGoalId,
			arm,
			control,
			sharedCeilingTokens,
			plannerSource,
			mainWorldLocation,
			correctedWorldLocation,
			expectedFacts: {
				movedRoom,
				strictBufferMinutes,
				staleDeadline,
				correctedDeadline,
			},
			timing,
			supervisor: supervisorReport,
			silence: {
				noiseEventId: "evt-01",
				noiseResource: "digest",
				intakeCovered,
				authorityActiveAtNoise,
				noiseDeliveries,
				noiseInferences,
				noiseBilled,
				noiseWakes,
				positiveControlEventId: "evt-02",
			},
			attemptedCounters,
			traceDir,
			traceMode,
			sinkFailures: traceSink.failures(),
			syntheticMarker,
		});
		const usage =
			proof && day.discovery.outcome === "unavailable"
				? await recoverDayUsage(
						day,
						{
							database,
							source: discoverySource,
							direct: discoveryDirect,
							proof,
							hex: signingKeyHex,
						},
						socketPath,
					)
				: null;
		return { day, usage };
	}
}

export async function runSoloVsTeamIntegratedDay(options?: {
	readonly seed?: number;
	readonly personKey?: string;
	readonly sharedCeilingTokens?: number;
	readonly control?: IntegratedDayControl;
	readonly planner?: IntegratedDayPlanner;
	readonly plannerModule?: string;
}): Promise<{
	readonly solo: IntegratedDayReport;
	readonly team: IntegratedDayReport;
}> {
	const base = {
		seed: options?.seed ?? DEFAULT_INTEGRATED_DAY_SEED,
		personKey: options?.personKey ?? "alex",
		sharedCeilingTokens:
			options?.sharedCeilingTokens ?? DEFAULT_SHARED_CEILING_TOKENS,
		control: options?.control ?? "normal",
		planner: options?.planner,
		plannerModule: options?.plannerModule,
	};
	const solo = await runIntegratedDay({ ...base, arm: "solo" });
	const team = await runIntegratedDay({ ...base, arm: "team" });
	return { solo, team };
}
