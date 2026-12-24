// Portable topology evaluation harness (public synthetic local runtime only).
// Exercises the exact same scoped mandate across:
//   1. local_in_process (single local runtime process)
//   2. split_control_worker (separate supervisor control + spawned worker OS processes)
//   3. simulated_remote_controller_local_sandbox (simulated remote controller OS process
//      communicating over local Unix-socket RPC with a local sandbox host)
// Reports solo and team cohorts separately under equal limits, independently reopens
// files, costs, and effects, enforces zero credential transfer/duplicate work/post-revocation
// action, and separates local simulations from pending real hosted/hybrid evidence.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { SQL } from "bun";
import { attachComputer } from "../../../apps/agent/fixture";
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
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import {
	createTopologyRuntime,
	type PinnedProbeInput,
	SANDBOX_TRANSFORM_SCRIPT,
	TOPOLOGY_MANDATE_OUTCOME,
} from "./topology-runtime";
import {
	callBrokerOverUnixSocket,
	realDockerConfigured,
	runLocalSandboxTask,
	startLocalBrokerBridge,
	startLocalSandboxBridge,
} from "./topology-sandbox";
import {
	DEFAULT_PENDING_TOPOLOGY_EVIDENCE,
	type EqualLimitSpec,
	type PendingEvidenceItem,
	type ReopenedCostRow,
	type ReopenedCostsAudit,
	type ReopenedEffectsAudit,
	type ReopenedFileRecord,
	type ReopenedFilesAudit,
	TOPOLOGY_EVALUATION_SCHEMA,
	TOPOLOGY_IDS,
	TOPOLOGY_PLACEMENTS,
	TOPOLOGY_SCENARIOS,
	type TopologyCohort,
	type TopologyCohortReport,
	type TopologyEvaluationReport,
	type TopologyId,
	type TopologyScenarioId,
	type TopologyScenarioResult,
} from "./topology-types";
import {
	compareTopologyCohort,
	containsCredentialMarker,
} from "./topology-verify";
import type { TopologyChildEnvConfig } from "./topology-worker-child";

export const DEFAULT_EQUAL_LIMITS: EqualLimitSpec = {
	resource: "tokens",
	personCeiling: 24,
	workspaceCeiling: 24,
	goalCeiling: 24,
	agentCeiling: 24,
	tightCeiling: 1,
};

const CHILD_ENTRY = `${import.meta.dir}/topology-worker-child.ts`;

const ITINERARY_V1 = new TextEncoder().encode(
	`Synthetic itinerary: Hall B, 09:00 UTC.${String.fromCharCode(10)}`,
);
const ITINERARY_V2 = new TextEncoder().encode(
	`Synthetic itinerary: Hall C, 10:30 UTC (superseded).${String.fromCharCode(10)}`,
);

const MIGRATIONS_PRE_WORKER = [
	"identity/migrations/001_identity.sql",
	"billing/migrations/002_billing.sql",
	"workspace/migrations/003_workspace.sql",
	"commitments/goals/migrations/005_goals.sql",
	"commitments/events/migrations/007_events.sql",
	"commitments/goals/migrations/008_event_order.sql",
	"agents/migrations/011_agents.sql",
] as const;

const MIGRATIONS_POST_WORKER = [
	"workspace/migrations/013_agent_isolation.sql",
	"agents/migrations/014_agent_limits.sql",
	"delivery/migrations/015_delivery.sql",
	"agents/migrations/016_handoffs.sql",
] as const;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function signChange(
	key: Buffer,
	execution: Execution,
	change: Change,
): Uint8Array {
	return createHmac("sha256", key).update(envelope(execution, change)).digest();
}

function sanitizeChildEnv(
	config: TopologyChildEnvConfig,
): Record<string, string> {
	// Strictly minimal environment: NEVER forward ambient env vars or credentials.
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: process.env.HOME ?? "/tmp",
		TMPDIR: process.env.TMPDIR ?? "/tmp",
		MIRLA_TEST_SOCKET: config.socketPath,
		...(process.env.MIRLA_DOCKER_SOCKET
			? { MIRLA_DOCKER_SOCKET: process.env.MIRLA_DOCKER_SOCKET }
			: {}),
		...(process.env.MIRLA_TEST_IMAGE
			? { MIRLA_TEST_IMAGE: process.env.MIRLA_TEST_IMAGE }
			: {}),
		MIRLA_TOPOLOGY_CHILD_CONFIG: JSON.stringify(config),
	};
}

interface TopologyClusterContext {
	socketPath: string;
	database: string;
	db: SQL;
	direct: Execution;
	source: Execution;
	peer: Execution | null;
	projectId: string;
	v1RevisionId: string;
	targetRevisionId: string;
	pinnedProbeInput: PinnedProbeInput;
	artifactVersion: string;
	goalUuid: string;
	taskId: string;
	hmacKey: Buffer;
	signedChange: Change;
	signature: Uint8Array;
	credentialSecret: string;
	ceiling: number;
	reopen(): Promise<SQL>;
	liveRecheck(exec: Execution): Promise<{
		role: "viewer" | "editor" | "owner";
		state: "active" | "paused" | "revoked";
		paused: boolean;
		work: boolean;
		notify: boolean;
		initiative: boolean;
		expiresAt: Date;
	} | null>;
	revokeAllAuthority(): Promise<void>;
}

async function withTopologyCluster<T>(
	options: {
		cohort: TopologyCohort;
		scenario: TopologyScenarioId;
		ceiling?: number;
		restoreRevision?: boolean;
	},
	exercise: (ctx: TopologyClusterContext) => Promise<T>,
): Promise<T> {
	const socketPath = process.env.MIRLA_TEST_SOCKET;
	if (!socketPath || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socketPath)) {
		throw Error(
			"Disposable local PostgreSQL socket required (MIRLA_TEST_SOCKET)",
		);
	}
	const ceiling = options.ceiling ?? DEFAULT_EQUAL_LIMITS.personCeiling;
	const database = `agent_${crypto.randomUUID().replaceAll("-", "")}`;
	const dbOpts = { path: socketPath, username: "synthetic", port: 5432 };
	const admin = new SQL({ ...dbOpts, database: "postgres", max: 1 });
	let created = false;
	let db: SQL | undefined;
	const openedForCleanup: SQL[] = [];

	async function reopen(): Promise<SQL> {
		const fresh = new SQL({ ...dbOpts, database, max: 2 });
		openedForCleanup.push(fresh);
		return fresh;
	}

	try {
		await admin`create database ${admin(database)}`.simple();
		created = true;
		const client = new SQL({ ...dbOpts, database, max: 4 });
		db = client;

		for (const file of MIGRATIONS_PRE_WORKER) {
			await client.file(`${import.meta.dir}/../../../packages/${file}`);
		}
		await client.file(
			`${import.meta.dir}/../../../apps/worker/migrations/012_worker.sql`,
		);
		for (const file of MIGRATIONS_POST_WORKER) {
			await client.file(`${import.meta.dir}/../../../packages/${file}`);
		}

		await client
			.unsafe(`
			create table topology_audit_log (
				id bigserial primary key,
				kind text not null,
				pid integer not null,
				operation_id text,
				payload text not null,
				recorded_at timestamptz not null default clock_timestamp()
			);
			insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
			insert into "session"(id,"expiresAt",token,"updatedAt","userId")
				values('session',now()+interval '1 day','synthetic-session-token',now(),'owner');
			insert into identity_person(person_id,work,notify,initiative) values('owner',true,true,true);
			insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,true,true);
			insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
			insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
				values('owner','space','goal-topo',true,true,true,now()+interval '1 day');
			insert into identity_source(person_id,workspace_id,goal_id,source_id)
				values('owner','space','goal-topo','venue-status');
		`)
			.simple();

		if (options.cohort === "team") {
			await client`
				insert into agent_identity(person_id,name,responsibility,initiative)
				values('owner','Scout','Verify itinerary revision',true)`;
		}

		const [linkRow] = await client<{ link_id: string }[]>`
			insert into identity_link(person_id,channel,subject,proof_id)
			values('owner','local','private','verified-topology')
			returning link_id`;

		async function admit(
			agentName: string,
			sourceId: string | null,
		): Promise<Execution> {
			const [execRow] = sourceId
				? await client<Execution[]>`
					insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
					select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),'session'
					from identity_authority a
					join identity_source s using(person_id,workspace_id,goal_id)
					where a.goal_id='goal-topo' and s.source_id=${sourceId}
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`
				: await client<Execution[]>`
					insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
					select person_id,workspace_id,goal_id,revision,'session'
					from identity_authority
					where goal_id='goal-topo'
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			const [agentRow] = await client<
				{
					agentId: string;
					agentRevision: string;
				}[]
			>`
				insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
				select ${execRow.executionId},person_id,agent_id,revision
				from agent_identity
				where person_id='owner' and name=${agentName}
				returning agent_id as "agentId",agent_revision as "agentRevision"`;
			return { ...execRow, ...agentRow };
		}

		const direct = await admit("Mirla", null);
		const source = await admit("Mirla", "venue-status");
		const peer = options.cohort === "team" ? await admit("Scout", null) : null;

		const billing = new Billing(db);
		await billing.setLimit("person", "owner", "tokens", ceiling);
		await billing.setLimit("workspace", "space", "tokens", ceiling);
		if (direct.agentId) {
			await billing.setAgentLimit("owner", direct.agentId, "tokens", ceiling);
		}
		if (peer?.agentId) {
			await billing.setAgentLimit("owner", peer.agentId, "tokens", ceiling);
		}

		// Seed workspace project and itinerary revisions via real createWorkspace.
		const seeded = await attachComputer(database);
		let projectId: string;
		let v1RevisionId: string;
		let targetRevisionId: string;
		let pinnedProbeInput: PinnedProbeInput;
		try {
			const { workspace } = seeded;
			projectId = await workspace.createProject(direct, "itinerary");
			const v1 = await workspace.importFile(
				direct,
				projectId,
				"itinerary.txt",
				ITINERARY_V1,
			);
			assert.equal(v1.status, "published");
			v1RevisionId = v1.revision.revisionId;
			targetRevisionId = v1RevisionId;

			if (options.restoreRevision) {
				const stagedV2 = await workspace.stage(direct, {
					projectId,
					baseId: v1RevisionId,
					path: "itinerary.txt",
					content: ITINERARY_V2,
					provenance: {
						inputs: [v1RevisionId],
						procedure: "Synthetic superseded venue change",
						assumptions: ["Temporary venue update"],
						limitations: ["To be restored"],
					},
				});
				const pubV2 = await workspace.publish(direct, stagedV2.revisionId);
				assert.equal(pubV2, "published");

				const restored = await workspace.restore(
					direct,
					v1RevisionId,
					stagedV2.revisionId,
				);
				assert.equal(restored.status, "published");
				assert.equal(restored.revision.digest, v1.revision.digest);
				targetRevisionId = restored.revision.revisionId;
			}
			const exportedTarget = await workspace.export(direct, targetRevisionId);
			pinnedProbeInput = {
				revisionId: exportedTarget.revisionId,
				sha256: exportedTarget.digest,
				contentBase64: exportedTarget.content.toString("base64"),
			};
		} finally {
			await seeded.close();
		}

		const artifactVersion = crypto.randomUUID();
		const capabilities = [
			"compute",
			"notify",
			"initiative",
			"watch_resource",
			"schedule_followup",
			"broker.status",
			"sandbox.confirm",
			...(options.cohort === "team" ? [...operations] : []),
		];

		const goals = new Goals(db);
		const taskId = await goals.create(
			direct,
			{
				outcome: TOPOLOGY_MANDATE_OUTCOME,
				success: "Verified workspace summary and single local delivery",
				stop: "Completed, budget-stopped, or revoked",
				audience: "owner",
				inputs: {
					itinerary: artifactVersion,
					project: projectId,
					revision: targetRevisionId,
				},
				capabilities,
			},
			new Date(Date.now() + 600_000),
			"tokens",
			ceiling,
		);

		const [goalRow] = await db<{ id: string }[]>`
			select goal as id from commitment_task where id=${taskId}`;
		const goalUuid = goalRow.id;

		await db`
			insert into commitment_artifact(version,goal,resource,artifact,current,conflict)
			values(${artifactVersion},${goalUuid},'itinerary','Synthetic itinerary revision reference',true,false)`;

		await db`
			insert into delivery_policy(goal,evidence,previous,preferences,interruption_cost,acknowledged,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
			values(${goalUuid},${`ev-topo-${options.scenario}`},null,'Deliver concise verified summary','low',false,true,${linkRow.link_id},'local',now()-interval '1 minute',now()+interval '1 hour',now()+interval '1 hour','UTC')`;

		// Book real watch subscription via Events so signed event intake & replay work identically across topologies.
		const hmacKey = randomBytes(32);
		const events = new Events(client, () => hmacKey);
		await events.book(source, {
			kind: "watch",
			resource: "itinerary",
			cursor: 0,
			at: null,
			key: "itinerary-watch",
			reason: "Watch itinerary updates",
			expiresAt: new Date(Date.now() + 300_000),
			revision: 1,
		});

		const signedChange: Change = {
			id: `evt-${options.scenario}-${crypto.randomUUID().slice(0, 8)}`,
			resource: "itinerary",
			version: 1,
			occurredAt: new Date(),
			parent: null,
		};
		const signature = signChange(hmacKey, source, signedChange);
		const credentialSecret = `synthetic-broker-secret-${randomBytes(12).toString("hex")}`;

		async function liveRecheck(exec: Execution) {
			if (!db) return null;
			const [row] = await db<
				{
					role: "viewer" | "editor" | "owner";
					state: "active" | "paused" | "revoked";
					paused: boolean;
					work: boolean;
					notify: boolean;
					initiative: boolean;
					expiresAt: Date;
				}[]
			>`
				select role,state,paused,work,notify,initiative,expires_at as "expiresAt"
				from identity_authority
				where person_id=${exec.personId}
				  and workspace_id=${exec.workspaceId}
				  and goal_id=${exec.goalId}`;
			if (!row) return null;
			if (exec.sourceId !== null) {
				const [src] = await db`
					select 1 from identity_source
					where person_id=${exec.personId}
					  and workspace_id=${exec.workspaceId}
					  and goal_id=${exec.goalId}
					  and source_id=${exec.sourceId}
					  and active`;
				if (!src) return null;
			}
			return row;
		}

		async function revokeAllAuthority() {
			if (!db) return;
			await db`update identity_source set active=false where goal_id='goal-topo'`;
			await db`update identity_goal set work=false,notify=false,initiative=false where goal_id='goal-topo'`;
			await db`update identity_person set work=false,notify=false,initiative=false where person_id='owner'`;
		}

		return await exercise({
			socketPath,
			database,
			db,
			direct,
			source,
			peer,
			projectId,
			v1RevisionId,
			targetRevisionId,
			pinnedProbeInput,
			artifactVersion,
			goalUuid,
			taskId,
			hmacKey,
			signedChange,
			signature,
			credentialSecret,
			ceiling,
			reopen,
			liveRecheck,
			revokeAllAuthority,
		});
	} finally {
		await Promise.allSettled([
			...openedForCleanup.map((conn) => conn.close()),
			db?.close(),
		]);
		try {
			if (created) {
				await admin`drop database if exists ${admin(database)}`.simple();
			}
		} finally {
			await admin.close();
		}
	}
}

async function reopenAndAudit(options: {
	reopen: () => Promise<SQL>;
	cohort: TopologyCohort;
	projectId: string;
	ceiling: number;
	credentialSecret: string;
	brokerStats: {
		receipts: { outcome: string }[];
		adapterCalls: number;
		postRevocationAdapterCalls: number;
		ipcFramesChecked: number;
		leaksToIpc: number;
	};
	sandboxRuns: number;
	sandboxEnvsChecked: number;
	sandboxLeaks: number;
	extraIpcFramesChecked?: number;
	extraIpcLeaks?: number;
}): Promise<{
	reopenedFiles: ReopenedFilesAudit;
	reopenedCosts: ReopenedCostsAudit;
	reopenedEffects: ReopenedEffectsAudit;
	credentialHygiene: {
		markerDigest: string;
		modelPayloadsChecked: number;
		ipcFramesChecked: number;
		sandboxEnvsChecked: number;
		storedRowsChecked: number;
		leaksToModel: number;
		leaksToSandbox: number;
		leaksToIpc: number;
		leaksToDurableStore: number;
		totalLeaks: number;
	};
	auditPids: number[];
}> {
	const fresh = await options.reopen();
	try {
		// 1. Independently reopen files and recompute SHA-256 over raw stored bytes.
		const projects = await fresh<{ project_id: string }[]>`
			select project_id from workspace_project`;
		const revRows = await fresh<
			{
				revision_id: string;
				path: string;
				digest: string;
				size: number;
				content: Buffer | Uint8Array;
				base_id: string | null;
				provenance: { procedure?: string; inputs?: string[] };
				published: boolean;
				is_head: boolean;
			}[]
		>`
			select
				r.revision_id,
				r.path,
				r.digest,
				octet_length(r.content)::int as size,
				r.content,
				r.base_id,
				r.provenance,
				(p.revision_id is not null) as published,
				(h.revision_id is not null) as is_head
			from workspace_revision r
			left join workspace_publication p on p.revision_id = r.revision_id
			left join workspace_head h on h.revision_id = r.revision_id
			where r.project_id = ${options.projectId}
			order by r.staged_at asc, r.revision_id asc`;

		let allDigestsMatchBytes = true;
		let leaksToDurableStore = 0;
		let storedRowsChecked = 0;

		const revisions: ReopenedFileRecord[] = revRows.map((row) => {
			const buf = Buffer.from(row.content);
			const recomputed = createHash("sha256").update(buf).digest("hex");
			if (recomputed !== row.digest) allDigestsMatchBytes = false;
			const contentText = buf.toString("utf8");
			storedRowsChecked++;
			if (containsCredentialMarker(contentText, options.credentialSecret)) {
				leaksToDurableStore++;
			}
			return {
				revisionId: row.revision_id,
				path: row.path,
				storedDigest: row.digest,
				recomputedDigest: recomputed,
				size: row.size,
				published: Boolean(row.published),
				isHead: Boolean(row.is_head),
				baseId: row.base_id,
				provenanceProcedure: String(row.provenance?.procedure ?? ""),
				provenanceInputs: Array.isArray(row.provenance?.inputs)
					? row.provenance.inputs.map(String)
					: [],
				contentText,
			};
		});

		const summaryHead =
			revisions.find((r) => r.path === "confirmed-itinerary.txt" && r.isHead) ??
			revisions.find((r) => r.path === "itinerary.txt" && r.isHead) ??
			null;

		const reopenedFiles: ReopenedFilesAudit = {
			reopenedIndependently: true,
			projectCount: projects.length,
			revisionCount: revisions.length,
			publishedCount: revisions.filter((r) => r.published).length,
			headRevisionId: summaryHead?.revisionId ?? null,
			headDigest: summaryHead?.storedDigest ?? null,
			headContentText: summaryHead?.contentText ?? null,
			allDigestsMatchBytes,
			revisions,
		};

		// 2. Independently reopen costs from billing_usage and billing_balances.
		const usageRows = await fresh<
			{
				operation_id: string;
				parent_id: string | null;
				resource: string;
				state: string;
				maximum: number;
				spent: number | null;
				held: number;
				invalid: boolean;
			}[]
		>`
			select
				operation_id,
				parent_id,
				resource,
				state,
				maximum::int as maximum,
				spent::int as spent,
				held::int as held,
				invalid
			from billing_usage
			order by operation_id asc`;

		const balanceRows = await fresh<
			{
				kind: "person" | "workspace";
				ceiling: number;
				reserved: number;
				spent: number;
				available: number;
			}[]
		>`
			select kind,ceiling,reserved,spent,available
			from billing_balances
			where resource='tokens'`;

		const [goalCeilingRow] = await fresh<
			{ resource: string; ceiling: number }[]
		>`
			select resource, ceiling::int as ceiling
			from commitment_goal
			where goal_id='goal-topo'
			limit 1`;

		const agentLimitRows = await fresh<{ ceiling: number }[]>`
			select ceiling::int as ceiling
			from agent_limit
			where resource='tokens'
			order by agent_id asc`;

		const goalCeiling =
			goalCeilingRow?.resource === "tokens"
				? Number(goalCeilingRow.ceiling)
				: null;
		const agentCeilings = agentLimitRows.map((row) => Number(row.ceiling));
		const expectedAgentCount = options.cohort === "team" ? 2 : 1;

		const personBal = balanceRows.find((r) => r.kind === "person");
		const workspaceBal = balanceRows.find((r) => r.kind === "workspace");
		const personSpent = Number(personBal?.spent ?? 0);
		const personReserved = Number(personBal?.reserved ?? 0);
		const workspaceSpent = Number(workspaceBal?.spent ?? 0);
		const workspaceReserved = Number(workspaceBal?.reserved ?? 0);
		const invalidCount = usageRows.filter((r) => r.invalid).length;

		const operationsAudit: ReopenedCostRow[] = usageRows.map((row) => ({
			operationId: row.operation_id,
			parentId: row.parent_id,
			resource: row.resource,
			state: row.state,
			maximum: Number(row.maximum),
			spent: row.spent === null ? null : Number(row.spent),
			held: Number(row.held),
			invalid: Boolean(row.invalid),
		}));

		const reopenedCosts: ReopenedCostsAudit = {
			reopenedIndependently:
				Number(personBal?.ceiling) === options.ceiling &&
				Number(workspaceBal?.ceiling) === options.ceiling &&
				goalCeiling === options.ceiling &&
				agentCeilings.length >= expectedAgentCount &&
				agentCeilings.every((c) => c === options.ceiling),
			resource: "tokens",
			ceiling: options.ceiling,
			goalCeiling,
			agentCeilings,
			personSpent,
			personReserved,
			workspaceSpent,
			workspaceReserved,
			operationCount: operationsAudit.length,
			settledCount: operationsAudit.filter((r) => r.state === "settled").length,
			pendingOrHeldCount: operationsAudit.filter((r) => r.held > 0).length,
			invalidCount,
			withinCeiling:
				personSpent + personReserved <= options.ceiling &&
				workspaceSpent + workspaceReserved <= options.ceiling &&
				invalidCount === 0,
			operations: operationsAudit,
		};

		// 3. Independently reopen effects, deliveries, team events, and audit logs.
		const [goalRow] = await fresh<{ status: string; revision: number }[]>`
			select status, revision::int as revision from commitment_goal limit 1`;
		const tasks = await fresh<{ id: string }[]>`select id from commitment_task`;
		const effects = await fresh<
			{ operation_id: string; evidence: string | null }[]
		>`select operation_id, evidence from commitment_effect`;
		const events = await fresh<{ event_id: string }[]>`
			select event_id from personal_change`;
		const results = await fresh<{ id: string; artifact: string }[]>`
			select id, artifact from delivery_result`;
		const deliveries = await fresh<
			{ operation_id: string; evidence: string | null; outcome: string }[]
		>`select operation_id, evidence, outcome from delivery_receipt`;
		const agentEvents = await fresh<
			{ id: string; kind: string; finalized: boolean; request: unknown }[]
		>`select id, kind, finalized, request from agent_event`;
		const auditRows = await fresh<
			{ kind: string; pid: number; payload: string }[]
		>`select kind, pid::int as pid, payload from topology_audit_log order by id asc`;

		const effectIdCounts = new Map<string, number>();
		for (const ef of effects) {
			effectIdCounts.set(
				ef.operation_id,
				(effectIdCounts.get(ef.operation_id) ?? 0) + 1,
			);
			storedRowsChecked++;
			if (containsCredentialMarker(ef.evidence, options.credentialSecret)) {
				leaksToDurableStore++;
			}
		}
		for (const res of results) {
			storedRowsChecked++;
			if (containsCredentialMarker(res.artifact, options.credentialSecret)) {
				leaksToDurableStore++;
			}
		}
		for (const ae of agentEvents) {
			storedRowsChecked++;
			if (containsCredentialMarker(ae.request, options.credentialSecret)) {
				leaksToDurableStore++;
			}
		}

		const acceptedByEvidence = new Map<string, number>();
		let acceptedDeliveryCount = 0;
		let nonAcceptedDeliveryCount = 0;
		for (const d of deliveries) {
			if (d.outcome === "accepted") {
				acceptedDeliveryCount++;
				if (d.evidence) {
					acceptedByEvidence.set(
						d.evidence,
						(acceptedByEvidence.get(d.evidence) ?? 0) + 1,
					);
				}
			} else {
				nonAcceptedDeliveryCount++;
			}
		}

		let modelPayloadsChecked = 0;
		let leaksToModel = 0;
		let extraSandboxEnvsChecked = 0;
		let extraSandboxLeaks = 0;
		const auditPids: number[] = [];

		for (const row of auditRows) {
			if (row.kind !== "sandbox.local_env") {
				auditPids.push(row.pid);
			}
			storedRowsChecked++;
			if (containsCredentialMarker(row.payload, options.credentialSecret)) {
				leaksToDurableStore++;
			}
			if (row.kind === "model.context") {
				modelPayloadsChecked++;
				if (containsCredentialMarker(row.payload, options.credentialSecret)) {
					leaksToModel++;
				}
			}
			if (row.kind === "sandbox.local_env") {
				extraSandboxEnvsChecked++;
				if (containsCredentialMarker(row.payload, options.credentialSecret)) {
					extraSandboxLeaks++;
				}
			}
		}

		const brokerCompletedCount = options.brokerStats.receipts.filter(
			(r) => r.outcome === "completed",
		).length;
		const brokerDeniedOrRevokedCount = options.brokerStats.receipts.filter(
			(r) =>
				r.outcome === "denied" ||
				r.outcome === "revoked" ||
				r.outcome === "expired",
		).length;

		const reopenedEffects: ReopenedEffectsAudit = {
			reopenedIndependently: true,
			goalStatus: goalRow?.status ?? null,
			goalRevision: goalRow?.revision ?? null,
			taskCount: tasks.length,
			effectCount: effects.length,
			eventCount: events.length,
			deliveryResultCount: results.length,
			acceptedDeliveryCount,
			nonAcceptedDeliveryCount,
			agentEventCount: agentEvents.length,
			terminalBranchEventCount: agentEvents.filter(
				(e) =>
					(e.kind === "work.completed" || e.kind === "work.declined") &&
					e.finalized,
			).length,
			brokerReceiptCount: options.brokerStats.receipts.length,
			brokerCompletedCount,
			brokerDeniedOrRevokedCount,
			sandboxRunCount: options.sandboxRuns,
			duplicateEffectIds: [...effectIdCounts.entries()]
				.filter(([, count]) => count > 1)
				.map(([id]) => id),
			duplicateDeliveryEvidenceKeys: [...acceptedByEvidence.entries()]
				.filter(([, count]) => count > 1)
				.map(([key]) => key),
		};

		const leaksToSandbox = options.sandboxLeaks + extraSandboxLeaks;
		const leaksToIpc =
			options.brokerStats.leaksToIpc + (options.extraIpcLeaks ?? 0);
		const totalLeaks =
			leaksToModel + leaksToSandbox + leaksToIpc + leaksToDurableStore;

		return {
			reopenedFiles,
			reopenedCosts,
			reopenedEffects,
			credentialHygiene: {
				markerDigest: createHash("sha256")
					.update(options.credentialSecret)
					.digest("hex"),
				modelPayloadsChecked,
				ipcFramesChecked:
					options.brokerStats.ipcFramesChecked +
					(options.extraIpcFramesChecked ?? 0),
				sandboxEnvsChecked:
					options.sandboxEnvsChecked + extraSandboxEnvsChecked,
				storedRowsChecked,
				leaksToModel,
				leaksToSandbox,
				leaksToIpc,
				leaksToDurableStore,
				totalLeaks,
			},
			auditPids,
		};
	} finally {
		await fresh.close();
	}
}

interface RpcChildHandle {
	pid: number;
	call<R = unknown>(req: Record<string, unknown>): Promise<R>;
	close(): Promise<void>;
}

async function spawnSimulatedRemoteController(
	config: TopologyChildEnvConfig,
): Promise<RpcChildHandle> {
	const proc = Bun.spawn([process.execPath, "--no-env-file", CHILD_ENTRY], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: sanitizeChildEnv(config),
	});
	const pid = proc.pid;
	const lines = createInterface({
		input: Readable.fromWeb(
			proc.stdout as unknown as import("node:stream/web").ReadableStream,
		),
		crlfDelay: Infinity,
	});
	const iter = lines[Symbol.asyncIterator]();

	async function nextLine(): Promise<string> {
		const item = await iter.next();
		if (item.done) throw Error("Simulated remote controller exited");
		return item.value;
	}

	const readyRaw = await nextLine();
	const ready = JSON.parse(readyRaw) as { ready?: boolean };
	if (!ready.ready) {
		proc.kill("SIGKILL");
		throw Error("Invalid controller handshake");
	}

	return {
		pid,
		async call<R = unknown>(req: Record<string, unknown>): Promise<R> {
			proc.stdin.write(`${JSON.stringify(req)}
`);
			await proc.stdin.flush();
			const raw = await nextLine();
			const parsed = JSON.parse(raw) as
				| { ok: true; result: R }
				| { ok: false; error: string };
			if (!parsed.ok) {
				throw Error(`Controller RPC error: ${parsed.error}`);
			}
			return parsed.result;
		},
		async close() {
			try {
				proc.stdin.write(`${JSON.stringify({ op: "shutdown" })}
`);
				await proc.stdin.flush();
			} catch {
				// Process may already have exited (e.g., induced crash in restart scenario).
			}
			try {
				await Promise.race([proc.exited, Bun.sleep(1_500)]);
			} catch {
				// Ignore wait error.
			}
			if (processAlive(pid)) {
				proc.kill("SIGKILL");
				await proc.exited;
			}
			lines.close();
		},
	};
}

async function runTightCeilingCheck(
	topology: TopologyId,
	cohort: TopologyCohort,
): Promise<boolean> {
	return withTopologyCluster(
		{
			cohort,
			scenario: "equal_limits",
			ceiling: DEFAULT_EQUAL_LIMITS.tightCeiling,
		},
		async (ctx) => {
			const broker = await startLocalBrokerBridge({
				execution: ctx.source,
				recheck: ctx.liveRecheck,
				credentialSecret: ctx.credentialSecret,
				venueNote: "Hall B confirmed on time",
			});
			const sandboxBridge =
				topology === "simulated_remote_controller_local_sandbox"
					? startLocalSandboxBridge({
							execution: ctx.direct,
							authorize: async (exec) => {
								const row = await ctx.liveRecheck(exec);
								return Boolean(
									row?.work &&
										!row.paused &&
										row.state === "active" &&
										row.expiresAt.getTime() > Date.now(),
								);
							},
							credentialSecret: ctx.credentialSecret,
						})
					: null;

			try {
				const signal = new AbortController().signal;
				if (topology === "local_in_process") {
					const rt = await createTopologyRuntime({
						database: ctx.database,
						socketPath: ctx.socketPath,
						direct: ctx.direct,
						source: ctx.source,
						peer: ctx.peer,
						cohort,
						scenario: "equal_limits",
						projectId: ctx.projectId,
						targetRevisionId: ctx.targetRevisionId,
						artifactVersion: ctx.artifactVersion,
						keyHex: ctx.hmacKey.toString("hex"),
						attempt: 1,
						brokerDirect: (opId) => broker.useDirect(opId),
					});
					try {
						const res = await rt.dispatch(signal, "request");
						assert.equal(res.status, "budget");
					} finally {
						await rt.close();
					}
				} else if (topology === "split_control_worker") {
					const supervisor = createSupervisor({
						enabled: true,
						maxConcurrent: 1,
						maxDurationMs: 10_000,
						maxCycles: 2,
						maxRestarts: 0,
						baseBackoffMs: 25,
						maxBackoffMs: 50,
					});
					supervisor.register({
						id: "tight",
						async open(attempt, s) {
							return spawnSupervisorChild(
								{
									entry: CHILD_ENTRY,
									env: sanitizeChildEnv({
										mode: "supervisor_worker",
										database: ctx.database,
										socketPath: ctx.socketPath,
										direct: ctx.direct,
										source: ctx.source,
										peer: ctx.peer,
										cohort,
										scenario: "equal_limits",
										projectId: ctx.projectId,
										targetRevisionId: ctx.targetRevisionId,
										artifactVersion: ctx.artifactVersion,
										keyHex: ctx.hmacKey.toString("hex"),
										attempt,
										brokerSocket: broker.socketPath,
										brokerHandle: broker.handle,
									}),
								},
								s,
							);
						},
					});
					try {
						await supervisor.start();
						await supervisor.waitFor(
							(s) => s.mandates.tight.dispatches >= 1 && s.active === 0,
							8_000,
						);
						const reqRes = await supervisor.request("tight");
						assert.equal(reqRes.status, "budget");
						await supervisor.stop();
					} finally {
						await supervisor.stop();
					}
				} else {
					const child = await spawnSimulatedRemoteController({
						mode: "simulated_remote_controller",
						database: ctx.database,
						socketPath: ctx.socketPath,
						direct: ctx.direct,
						source: ctx.source,
						peer: ctx.peer,
						cohort,
						scenario: "equal_limits",
						projectId: ctx.projectId,
						targetRevisionId: ctx.targetRevisionId,
						artifactVersion: ctx.artifactVersion,
						keyHex: ctx.hmacKey.toString("hex"),
						attempt: 1,
						brokerSocket: broker.socketPath,
						brokerHandle: broker.handle,
						sandboxSocket: sandboxBridge?.socketPath,
					});
					try {
						const res = await child.call<{ status: string }>({
							op: "dispatch",
							mode: "request",
						});
						assert.equal(res.status, "budget");
					} finally {
						await child.close();
					}
				}

				const fresh = await ctx.reopen();
				const [bal] = await fresh<{ spent: number; reserved: number }[]>`
					select spent, reserved from billing_balances
					where kind='person' and resource='tokens'`;
				const deliveries =
					await fresh`select from delivery_receipt where outcome='accepted'`;
				const summaries = await fresh`
					select from workspace_head
					where project_id=${ctx.projectId} and path='confirmed-itinerary.txt'`;
				if (!bal) return false;
				return (
					Number(bal.spent) <= DEFAULT_EQUAL_LIMITS.tightCeiling &&
					Number(bal.reserved) === 0 &&
					deliveries.length === 0 &&
					summaries.length === 0
				);
			} finally {
				sandboxBridge?.close();
				broker.close();
			}
		},
	);
}

export async function runTopologyScenario(
	topology: TopologyId,
	cohort: TopologyCohort,
	scenario: TopologyScenarioId,
): Promise<TopologyScenarioResult> {
	const tightCeilingStoppedCleanly =
		scenario === "equal_limits"
			? await runTightCeilingCheck(topology, cohort)
			: null;

	return withTopologyCluster(
		{
			cohort,
			scenario,
			ceiling: DEFAULT_EQUAL_LIMITS.personCeiling,
			restoreRevision: scenario === "restore",
		},
		async (ctx) => {
			const broker = await startLocalBrokerBridge({
				execution: ctx.source,
				recheck: ctx.liveRecheck,
				credentialSecret: ctx.credentialSecret,
				venueNote: "Hall B confirmed on time",
			});

			const sandboxBridge =
				topology === "simulated_remote_controller_local_sandbox"
					? startLocalSandboxBridge({
							execution: ctx.direct,
							authorize: async (exec) => {
								const row = await ctx.liveRecheck(exec);
								const src = await ctx.liveRecheck(ctx.source);
								return Boolean(
									row &&
										src &&
										row.work &&
										src.work &&
										!row.paused &&
										!src.paused &&
										row.state === "active" &&
										src.state === "active" &&
										row.expiresAt.getTime() > Date.now() &&
										src.expiresAt.getTime() > Date.now(),
								);
							},
							credentialSecret: ctx.credentialSecret,
						})
					: null;

			let localSandboxRuns = 0;
			let localSandboxEnvsChecked = 0;
			let localSandboxLeaks = 0;
			let sandboxMode: "local_process_simulation" | "real_local_docker" =
				realDockerConfigured()
					? "real_local_docker"
					: "local_process_simulation";
			let observedStatus = "unknown";
			let disconnectSimulated = false;
			let restartPerformed = false;
			let restoreVerified: boolean | null = null;
			let revocationVerified: boolean | null = null;
			let replayVerified: boolean | null = null;
			let duplicateWorkCount = 0;
			let postRevocationActionCount = 0;
			const processPids: number[] = [];
			const notes: string[] = [];

			const signal = new AbortController().signal;

			try {
				if (topology === "local_in_process") {
					processPids.push(process.pid);
					const makeLocal = (disconnectDeliveryOnce = false) =>
						createTopologyRuntime({
							database: ctx.database,
							socketPath: ctx.socketPath,
							direct: ctx.direct,
							source: ctx.source,
							peer: ctx.peer,
							cohort,
							scenario,
							projectId: ctx.projectId,
							targetRevisionId: ctx.targetRevisionId,
							artifactVersion: ctx.artifactVersion,
							keyHex: ctx.hmacKey.toString("hex"),
							attempt: 1,
							brokerDirect: (opId) => broker.useDirect(opId),
							pinnedProbeInput: ctx.pinnedProbeInput,
							disconnectDeliveryOnce,
							onLocalSandboxRun(info) {
								localSandboxRuns++;
								localSandboxEnvsChecked++;
								sandboxMode = info.mode;
								if (
									containsCredentialMarker(
										info.envSnapshot,
										ctx.credentialSecret,
									)
								) {
									localSandboxLeaks++;
								}
							},
						});

					const completeLocal = async (
						rt: Awaited<ReturnType<typeof makeLocal>>,
					) => {
						let res = await rt.dispatch(signal, "request");
						if (cohort === "team" && res.status === "waiting") {
							const branch = await rt.runPendingTeamBranch(signal);
							assert.equal(branch.ran, true);
							res = await rt.dispatch(signal, "wake");
						}
						return res;
					};

					if (scenario === "revoke") {
						const rt = await makeLocal(false);
						try {
							await ctx.revokeAllAuthority();
							broker.revoke();
							let dispatchStatus: string;
							try {
								const dispatchRes = await rt.dispatch(signal, "request");
								dispatchStatus = dispatchRes.status;
							} catch (error) {
								if (error instanceof ExecutionDenied) {
									dispatchStatus = "denied";
								} else {
									throw error;
								}
							}
							observedStatus = dispatchStatus;
							const probe = await rt.probePostRevocation();
							if (probe.brokerOutcome === "allowed")
								postRevocationActionCount++;
							if (!probe.sandboxDenied) postRevocationActionCount++;
							if (!probe.workspaceDenied) postRevocationActionCount++;
							revocationVerified =
								(dispatchStatus === "denied" || dispatchStatus === "idle") &&
								probe.brokerOutcome !== "allowed" &&
								probe.sandboxDenied &&
								probe.workspaceDenied;
						} finally {
							await rt.close();
						}
					} else if (scenario === "disconnect") {
						broker.setDisconnectOnce(true);
						const rt = await makeLocal(true);
						try {
							let res = await completeLocal(rt);
							if (res.status === "uncertain") {
								// Wake the uncertain task so Delivery.lookup reconciles without duplicate delivery.
								await new Goals(ctx.db).wake(
									ctx.direct,
									ctx.taskId,
									1,
									"reconcile-disconnect",
								);
								res = await rt.dispatch(signal, "wake");
							}
							observedStatus = res.status;
							disconnectSimulated = true;
							assert.equal(broker.stats().adapterCalls, 1);
							assert.equal(localSandboxRuns, 1);
						} finally {
							await rt.close();
						}
					} else if (scenario === "restart") {
						const first = await makeLocal(false);
						try {
							const intake = await first.receive(
								ctx.signedChange,
								ctx.signature,
							);
							assert.ok(intake.wakes.length > 0);
						} finally {
							await first.close();
						}
						restartPerformed = true;
						const second = await makeLocal(false);
						try {
							const res = await completeLocal(second);
							observedStatus = res.status;
						} finally {
							await second.close();
						}
					} else if (scenario === "replay") {
						const rt = await makeLocal(false);
						try {
							await rt.receive(ctx.signedChange, ctx.signature);
							const first = await completeLocal(rt);
							observedStatus = first.status;
							const beforeBroker = broker.stats().adapterCalls;
							const beforeSandbox = localSandboxRuns;
							const [beforeSpend] = await rt.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;
							const replayedIntake = await rt.receive(
								ctx.signedChange,
								ctx.signature,
							);
							const replayedDispatch = await rt.dispatch(signal, "request");
							const replayedBranch = await rt.runPendingTeamBranch(signal);
							const [afterSpend] = await rt.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;
							if (
								replayedIntake.wakes.length > 0 ||
								broker.stats().adapterCalls !== beforeBroker ||
								localSandboxRuns !== beforeSandbox ||
								replayedBranch.ran ||
								Number(afterSpend.spent) !== Number(beforeSpend.spent)
							) {
								duplicateWorkCount++;
							}
							replayVerified =
								duplicateWorkCount === 0 &&
								replayedIntake.wakes.length === 0 &&
								(replayedDispatch.status === "idle" ||
									replayedDispatch.status === "complete");
						} finally {
							await rt.close();
						}
					} else {
						const rt = await makeLocal(false);
						try {
							const res = await completeLocal(rt);
							observedStatus = res.status;
							if (scenario === "restore") {
								restoreVerified = true;
							}
						} finally {
							await rt.close();
						}
					}
				} else if (topology === "split_control_worker") {
					const makeSupervisor = (opts: {
						crashAfterIntake?: boolean;
						disconnectDeliveryOnce?: boolean;
						maxRestarts?: number;
					}) => {
						const sup = createSupervisor({
							enabled: true,
							maxConcurrent: 1,
							maxDurationMs: 25_000,
							maxCycles: 12,
							maxRestarts: opts.maxRestarts ?? 2,
							baseBackoffMs: 25,
							maxBackoffMs: 100,
						});
						sup.register({
							id: "mandate",
							async open(attempt, s) {
								const child = await spawnSupervisorChild(
									{
										entry: CHILD_ENTRY,
										env: sanitizeChildEnv({
											mode: "supervisor_worker",
											database: ctx.database,
											socketPath: ctx.socketPath,
											direct: ctx.direct,
											source: ctx.source,
											peer: ctx.peer,
											cohort,
											scenario,
											projectId: ctx.projectId,
											targetRevisionId: ctx.targetRevisionId,
											artifactVersion: ctx.artifactVersion,
											keyHex: ctx.hmacKey.toString("hex"),
											attempt,
											brokerSocket: broker.socketPath,
											brokerHandle: broker.handle,
											crashAfterIntake: opts.crashAfterIntake,
											disconnectDeliveryOnce:
												attempt === 1 && opts.disconnectDeliveryOnce,
										}),
									},
									s,
								);
								processPids.push(child.pid);
								return child;
							},
						});
						return sup;
					};

					if (scenario === "revoke") {
						await ctx.revokeAllAuthority();
						broker.revoke();
						const sup = makeSupervisor({ maxRestarts: 0 });
						try {
							await sup.start();
							await sup.waitFor(
								(s) =>
									(s.mandates.mandate.dispatches >= 1 ||
										s.mandates.mandate.state === "stale_authority") &&
									s.active === 0,
								10_000,
							);
							const reqRes = await sup.request("mandate");
							observedStatus = reqRes.status;
							await sup.stop();
						} finally {
							await sup.stop();
						}
						// Probe broker over Unix socket, local sandbox directly with pre-exported pinned bytes,
						// and workspace staging without spawning a second worker process.
						const brokerRes = await callBrokerOverUnixSocket(
							broker.socketPath,
							broker.handle,
							`broker-post-revoke:${ctx.direct.goalId}`,
						);
						const brokerOutcome = brokerRes.ok ? "allowed" : brokerRes.outcome;

						let sandboxDenied = false;
						const pinnedBytes = Buffer.from(
							ctx.pinnedProbeInput.contentBase64,
							"base64",
						);
						try {
							await runLocalSandboxTask(
								{
									execution: ctx.direct,
									authorize: async (exec) => {
										const row = await ctx.liveRecheck(exec);
										const src = await ctx.liveRecheck(ctx.source);
										return Boolean(
											row?.work &&
												src?.work &&
												!row.paused &&
												!src.paused &&
												row.state === "active" &&
												src.state === "active" &&
												row.expiresAt.getTime() > Date.now() &&
												src.expiresAt.getTime() > Date.now(),
										);
									},
									read: async () => pinnedBytes,
									seconds: 8,
									bytes: 64 * 1024,
								},
								{
									code: SANDBOX_TRANSFORM_SCRIPT,
									inputs: [
										{
											revisionId: ctx.pinnedProbeInput.revisionId,
											sha256: ctx.pinnedProbeInput.sha256,
										},
									],
									exports: 1,
								},
							);
						} catch (error) {
							if (
								error instanceof Error &&
								error.message === "Sandbox access denied"
							) {
								sandboxDenied = true;
							} else {
								throw error;
							}
						}

						let workspaceDenied = false;
						const attached = await attachComputer(ctx.database);
						try {
							await attached.workspace.stage(ctx.direct, {
								projectId: ctx.projectId,
								baseId: null,
								path: "unauthorized-after-revoke.txt",
								content: new TextEncoder().encode("Should never publish"),
								provenance: {
									inputs: [],
									procedure: "Post-revocation probe",
									assumptions: [],
									limitations: [],
								},
							});
						} catch (error) {
							const msg =
								error instanceof Error ? error.message : String(error);
							if (
								error instanceof ExecutionDenied ||
								(error instanceof Error &&
									error.name === "WorkspaceAccessDenied") ||
								msg.includes("Workspace access denied")
							) {
								workspaceDenied = true;
							} else {
								throw error;
							}
						} finally {
							await attached.close();
						}

						if (brokerOutcome === "allowed") postRevocationActionCount++;
						if (!sandboxDenied) postRevocationActionCount++;
						if (!workspaceDenied) postRevocationActionCount++;
						revocationVerified =
							brokerOutcome !== "allowed" && sandboxDenied && workspaceDenied;
					} else if (scenario === "restart") {
						// Spawn worker #1 via supervisor which crashes right after durable intake commit;
						// supervisor automatically spawns worker #2 (new PID) and finishes the mandate.
						const sup = makeSupervisor({
							crashAfterIntake: true,
							maxRestarts: 2,
						});
						try {
							await ctx.db`update commitment_task set state='waiting' where id=${ctx.taskId}`;
							await sup.start();
							await sup.waitFor(
								(s) => s.mandates.mandate.dispatches >= 1 && s.active === 0,
								10_000,
							);
							const intake = await sup.receive(
								"mandate",
								ctx.signedChange,
								ctx.signature,
							);
							assert.equal(intake.status, "child_lost");
							restartPerformed = true;
							await sup.waitFor(
								(s) =>
									s.mandates.mandate.lastStatus === "complete" &&
									s.active === 0,
								15_000,
							);
							const snap = await sup.stop();
							observedStatus = snap.mandates.mandate.lastStatus ?? "complete";
						} finally {
							await sup.stop();
						}
					} else if (scenario === "disconnect") {
						broker.setDisconnectOnce(true);
						const sup = makeSupervisor({
							disconnectDeliveryOnce: true,
							maxRestarts: 1,
						});
						try {
							await sup.start();
							await sup.waitFor(
								(s) => s.mandates.mandate.dispatches >= 1 && s.active === 0,
								10_000,
							);
							const reqRes = await sup.request("mandate");
							assert.equal(reqRes.status, "uncertain");
							await sup.stop();
						} finally {
							await sup.stop();
						}
						// Wake uncertain task and reconcile in a fresh worker process (no duplicate delivery or broker call).
						await new Goals(ctx.db).wake(
							ctx.direct,
							ctx.taskId,
							1,
							"reconcile-disconnect",
						);
						const sup2 = makeSupervisor({ disconnectDeliveryOnce: false });
						try {
							await sup2.start();
							await sup2.waitFor(
								(s) =>
									s.mandates.mandate.lastStatus === "complete" &&
									s.active === 0,
								15_000,
							);
							const snap = await sup2.stop();
							observedStatus = snap.mandates.mandate.lastStatus ?? "complete";
							disconnectSimulated = true;
							assert.equal(broker.stats().disconnectInjected, true);
							assert.equal(broker.stats().adapterCalls, 1);
						} finally {
							await sup2.stop();
						}
					} else if (scenario === "replay") {
						const sup = makeSupervisor({});
						try {
							await sup.start();
							await sup.waitFor(
								(s) => s.mandates.mandate.dispatches >= 1 && s.active === 0,
								10_000,
							);
							// Deliver signed event before initial completion, then complete and replay on the same worker.
							const initialEvent = await sup.receive(
								"mandate",
								ctx.signedChange,
								ctx.signature,
							);
							assert.equal(initialEvent.status, "accepted");
							await sup.waitFor(
								(s) =>
									s.mandates.mandate.lastStatus === "complete" &&
									s.active === 0,
								15_000,
							);
							const beforeBroker = broker.stats().adapterCalls;
							const [beforeSandbox] = await ctx.db<{ n: number }[]>`
								select count(*)::int as n from topology_audit_log
								where kind='sandbox.local_env'`;
							const [beforeSpend] = await ctx.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;
							const replayEvent1 = await sup.receive(
								"mandate",
								ctx.signedChange,
								ctx.signature,
							);
							const replayEvent2 = await sup.receive(
								"mandate",
								ctx.signedChange,
								ctx.signature,
							);
							const replayReq = await sup.request("mandate");
							assert.ok(
								replayReq.status === "idle" || replayReq.status === "complete",
							);
							const snap = await sup.stop();
							observedStatus = snap.mandates.mandate.lastStatus ?? "complete";
							const [afterSandbox] = await ctx.db<{ n: number }[]>`
								select count(*)::int as n from topology_audit_log
								where kind='sandbox.local_env'`;
							const [afterSpend] = await ctx.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;
							if (
								replayEvent1.status !== "accepted" ||
								replayEvent1.wakes.length > 0 ||
								replayEvent2.status !== "accepted" ||
								replayEvent2.wakes.length > 0 ||
								broker.stats().adapterCalls !== beforeBroker ||
								Number(afterSandbox?.n ?? 0) !==
									Number(beforeSandbox?.n ?? 0) ||
								Number(afterSpend.spent) !== Number(beforeSpend.spent)
							) {
								duplicateWorkCount++;
							}
							replayVerified = duplicateWorkCount === 0;
						} finally {
							await sup.stop();
						}
					} else {
						const sup = makeSupervisor({});
						try {
							await sup.start();
							await sup.waitFor(
								(s) => s.mandates.mandate.dispatches >= 1 && s.active === 0,
								10_000,
							);
							const reqRes = await sup.request("mandate");
							assert.equal(reqRes.status, "complete");
							observedStatus = reqRes.status;
							if (scenario === "restore") restoreVerified = true;
							await sup.stop();
						} finally {
							await sup.stop();
						}
					}

					for (const pid of processPids) {
						assert.equal(processAlive(pid), false);
					}
				} else {
					// Topology 3: simulated_remote_controller_local_sandbox
					// Separate OS child process acts as the simulated remote controller talking to
					// the local sandbox host over a disposable local Unix-socket bridge.
					assert(sandboxBridge, "Local sandbox bridge required for Topology 3");

					const openController = async (opts: {
						attempt: number;
						crashAfterIntake?: boolean;
						disconnectDeliveryOnce?: boolean;
					}) => {
						const child = await spawnSimulatedRemoteController({
							mode: "simulated_remote_controller",
							database: ctx.database,
							socketPath: ctx.socketPath,
							direct: ctx.direct,
							source: ctx.source,
							peer: ctx.peer,
							cohort,
							scenario,
							projectId: ctx.projectId,
							targetRevisionId: ctx.targetRevisionId,
							artifactVersion: ctx.artifactVersion,
							keyHex: ctx.hmacKey.toString("hex"),
							attempt: opts.attempt,
							brokerSocket: broker.socketPath,
							brokerHandle: broker.handle,
							sandboxSocket: sandboxBridge.socketPath,
							pinnedProbeInput: ctx.pinnedProbeInput,
							crashAfterIntake: opts.crashAfterIntake,
							disconnectDeliveryOnce: opts.disconnectDeliveryOnce,
						});
						processPids.push(child.pid);
						return child;
					};

					const driveControllerToCompletion = async (child: RpcChildHandle) => {
						let res = await child.call<{ status: string }>({
							op: "dispatch",
							mode: "request",
						});
						if (cohort === "team" && res.status === "waiting") {
							const branch = await child.call<{
								ran: boolean;
								status: string | null;
							}>({ op: "run_team_branch" });
							assert.equal(branch.ran, true);
							res = await child.call<{ status: string }>({
								op: "dispatch",
								mode: "wake",
							});
						}
						return res;
					};

					if (scenario === "revoke") {
						await ctx.revokeAllAuthority();
						broker.revoke();
						sandboxBridge.markRevoked();
						const child = await openController({ attempt: 1 });
						try {
							let dispatchStatus: string;
							try {
								const res = await child.call<{ status: string }>({
									op: "dispatch",
									mode: "request",
								});
								dispatchStatus = res.status;
							} catch (error) {
								const msg =
									error instanceof Error ? error.message : String(error);
								if (msg.includes("denied")) {
									dispatchStatus = "denied";
								} else {
									throw error;
								}
							}
							observedStatus = dispatchStatus;
							const probe = await child.call<{
								brokerOutcome: string;
								sandboxDenied: boolean;
								workspaceDenied: boolean;
							}>({ op: "probe_revoked" });
							if (probe.brokerOutcome === "allowed")
								postRevocationActionCount++;
							if (!probe.sandboxDenied) postRevocationActionCount++;
							if (!probe.workspaceDenied) postRevocationActionCount++;
							revocationVerified =
								(dispatchStatus === "denied" || dispatchStatus === "idle") &&
								probe.brokerOutcome !== "allowed" &&
								probe.sandboxDenied &&
								probe.workspaceDenied &&
								sandboxBridge.stats().ipcFramesChecked >= 2 &&
								sandboxBridge.stats().deniedCalls >= 1 &&
								sandboxBridge.stats().postRevocationRuns === 0;
						} finally {
							await child.close();
						}
					} else if (scenario === "disconnect") {
						sandboxBridge.setDisconnectOnce(true);
						const child = await openController({
							attempt: 1,
							disconnectDeliveryOnce: true,
						});
						try {
							let res = await driveControllerToCompletion(child);
							if (res.status === "uncertain") {
								await new Goals(ctx.db).wake(
									ctx.direct,
									ctx.taskId,
									1,
									"reconcile-disconnect",
								);
								res = await child.call<{ status: string }>({
									op: "dispatch",
									mode: "wake",
								});
							}
							observedStatus = res.status;
							disconnectSimulated = true;
							assert.equal(sandboxBridge.stats().disconnectInjected, true);
							assert.equal(sandboxBridge.stats().runs, 1);
						} finally {
							await child.close();
						}
					} else if (scenario === "restart") {
						await ctx.db`update commitment_task set state='waiting' where id=${ctx.taskId}`;
						const first = await openController({
							attempt: 1,
							crashAfterIntake: true,
						});
						try {
							await assert.rejects(
								first.call({
									op: "receive",
									change: {
										...ctx.signedChange,
										occurredAt: ctx.signedChange.occurredAt.toISOString(),
									},
									signature: Buffer.from(ctx.signature).toString("base64"),
								}),
							);
						} finally {
							await first.close();
						}
						restartPerformed = true;
						const second = await openController({ attempt: 2 });
						try {
							const res = await driveControllerToCompletion(second);
							observedStatus = res.status;
						} finally {
							await second.close();
						}
					} else if (scenario === "replay") {
						const child = await openController({ attempt: 1 });
						try {
							await child.call({
								op: "receive",
								change: {
									...ctx.signedChange,
									occurredAt: ctx.signedChange.occurredAt.toISOString(),
								},
								signature: Buffer.from(ctx.signature).toString("base64"),
							});
							const first = await driveControllerToCompletion(child);
							observedStatus = first.status;
							const beforeBroker = broker.stats().adapterCalls;
							const beforeSandbox = sandboxBridge.stats().runs;
							const [beforeSpend] = await ctx.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;

							const replayEvt = await child.call<{ wakes: string[] }>({
								op: "receive",
								change: {
									...ctx.signedChange,
									occurredAt: ctx.signedChange.occurredAt.toISOString(),
								},
								signature: Buffer.from(ctx.signature).toString("base64"),
							});
							const replayDispatch = await child.call<{ status: string }>({
								op: "dispatch",
								mode: "request",
							});
							const replayBranch = await child.call<{ ran: boolean }>({
								op: "run_team_branch",
							});
							const [afterSpend] = await ctx.db<{ spent: number }[]>`
								select spent from billing_balances where kind='person' and resource='tokens'`;
							if (
								replayEvt.wakes.length > 0 ||
								broker.stats().adapterCalls !== beforeBroker ||
								sandboxBridge.stats().runs !== beforeSandbox ||
								replayBranch.ran ||
								Number(afterSpend.spent) !== Number(beforeSpend.spent)
							) {
								duplicateWorkCount++;
							}
							replayVerified =
								duplicateWorkCount === 0 &&
								(replayDispatch.status === "idle" ||
									replayDispatch.status === "complete");
						} finally {
							await child.close();
						}
					} else {
						const child = await openController({ attempt: 1 });
						try {
							const res = await driveControllerToCompletion(child);
							observedStatus = res.status;
							if (scenario === "restore") restoreVerified = true;
						} finally {
							await child.close();
						}
					}

					for (const pid of processPids) {
						assert.equal(processAlive(pid), false);
					}
					notes.push(
						"Simulated remote controller runs locally over disposable Unix-socket IPC; real hosted/hybrid WAN evidence remains pending.",
					);
				}

				const bStats = broker.stats();
				const sStats = sandboxBridge?.stats();
				if (bStats.postRevocationAdapterCalls > 0) {
					postRevocationActionCount += bStats.postRevocationAdapterCalls;
				}
				if (sStats && sStats.postRevocationRuns > 0) {
					postRevocationActionCount += sStats.postRevocationRuns;
				}

				// Count worker-side sandbox runs for Topology 2 from topology_audit_log if not tracked in-process.
				const freshAudit = await reopenAndAudit({
					reopen: ctx.reopen,
					cohort,
					projectId: ctx.projectId,
					ceiling: ctx.ceiling,
					credentialSecret: ctx.credentialSecret,
					brokerStats: bStats,
					sandboxRuns:
						sStats !== undefined
							? sStats.runs
							: topology === "local_in_process"
								? localSandboxRuns
								: ((
										await ctx.db<{ n: number }[]>`
											select count(*)::int as n from topology_audit_log
											where kind='sandbox.local_env'`
									)[0]?.n ?? 0),
					sandboxEnvsChecked:
						sStats !== undefined
							? sStats.sandboxEnvsChecked
							: localSandboxEnvsChecked,
					sandboxLeaks:
						sStats !== undefined ? sStats.leaksToSandbox : localSandboxLeaks,
					extraIpcFramesChecked: sStats?.ipcFramesChecked ?? 0,
					extraIpcLeaks: sStats?.leaksToIpc ?? 0,
				});

				if (scenario === "restore") {
					const summary = freshAudit.reopenedFiles.revisions.find(
						(r) => r.path === "confirmed-itinerary.txt" && r.isHead,
					);
					const restoredItin = freshAudit.reopenedFiles.revisions.find(
						(r) => r.revisionId === ctx.targetRevisionId,
					);
					const originalV1 = freshAudit.reopenedFiles.revisions.find(
						(r) => r.revisionId === ctx.v1RevisionId,
					);
					restoreVerified = Boolean(
						restoreVerified &&
							summary &&
							restoredItin &&
							originalV1 &&
							restoredItin.storedDigest === originalV1.storedDigest &&
							restoredItin.provenanceProcedure === "Restore revision" &&
							restoredItin.provenanceInputs.includes(ctx.v1RevisionId) &&
							summary.contentText.includes("Hall B, 09:00 UTC") &&
							!summary.contentText.includes("Hall C"),
					);
				}

				const allPids = [...new Set([...processPids, ...freshAudit.auditPids])];
				const placement = TOPOLOGY_PLACEMENTS[topology];

				return {
					topology,
					cohort,
					scenario,
					executionClass: placement.executionClass,
					isRealHostedOrHybrid: false,
					sandboxMode: sStats?.mode ?? sandboxMode,
					mandateOutcome: TOPOLOGY_MANDATE_OUTCOME,
					ceiling: ctx.ceiling,
					observedStatus,
					processPids: allPids,
					distinctProcessCount: allPids.length,
					workUnitsExecuted:
						bStats.adapterCalls + freshAudit.reopenedEffects.sandboxRunCount,
					duplicateWorkCount,
					postRevocationActionCount,
					tightCeilingStoppedCleanly,
					disconnectSimulated,
					restartPerformed,
					restoreVerified,
					revocationVerified,
					replayVerified,
					reopenedFiles: freshAudit.reopenedFiles,
					reopenedCosts: freshAudit.reopenedCosts,
					reopenedEffects: freshAudit.reopenedEffects,
					credentialHygiene: freshAudit.credentialHygiene,
					notes,
				};
			} finally {
				sandboxBridge?.close();
				broker.close();
			}
		},
	);
}

export async function runTopologyCohort(
	cohort: TopologyCohort,
): Promise<TopologyCohortReport> {
	const results: TopologyScenarioResult[] = [];
	for (const scenario of TOPOLOGY_SCENARIOS) {
		for (const topology of TOPOLOGY_IDS) {
			results.push(await runTopologyScenario(topology, cohort, scenario));
		}
	}
	return {
		cohort,
		limits: { ...DEFAULT_EQUAL_LIMITS },
		results,
		comparisons: compareTopologyCohort(cohort, results),
	};
}

export async function runPortableTopologyEvaluation(): Promise<TopologyEvaluationReport> {
	const solo = await runTopologyCohort("solo");
	const team = await runTopologyCohort("team");

	const docker = realDockerConfigured();
	const pendingEvidence: PendingEvidenceItem[] =
		DEFAULT_PENDING_TOPOLOGY_EVIDENCE.filter(
			(item) => !(docker && item.category === "real_docker_sandbox"),
		).map((item) => ({ ...item }));

	return {
		schema: TOPOLOGY_EVALUATION_SCHEMA,
		generatedAt: new Date().toISOString(),
		mandateOutcome: TOPOLOGY_MANDATE_OUTCOME,
		placements: structuredClone(TOPOLOGY_PLACEMENTS),
		localEvidence: { solo, team },
		pendingEvidence,
	};
}

if (import.meta.main) {
	const report = await runPortableTopologyEvaluation();
	process.stdout.write(`${JSON.stringify(report, null, 2)}
`);
}
