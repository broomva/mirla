import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { operations } from "../../../packages/agents/handoffs";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../../packages/identity";
import type { WorkerWideEvent } from "../../../packages/observability";
import { createWorkspace } from "../../../packages/workspace";
import { bounded } from "./constraint-process";
import { fixtureForArm } from "./trace-loss-fixtures";
import {
	compareTraceModes,
	gradeExecution,
	inspectLocalTelemetry,
	parseProcessReceipt,
	reopenDurableEvidence,
} from "./trace-loss-proof";
import {
	type ChildPhase,
	type LeaseSnapshot,
	type ProcessReceipt,
	TRACE_LOSS_GRADER_VERSION,
	type TraceLossArm,
	type TraceLossFault,
	type TraceLossMode,
	type TraceLossProofMode,
	type TraceLossReport,
	type TraceModeComparison,
} from "./trace-loss-types";

export interface RunTraceLossOptions {
	readonly arm: TraceLossArm;
	readonly traceMode: TraceLossMode;
	readonly faultMode?: TraceLossFault;
	readonly proofMode?: TraceLossProofMode;
	readonly overrideTraces?: (
		notifyOperationId: string,
	) => readonly WorkerWideEvent[];
}

const CHILD_PATH = join(import.meta.dir, "trace-loss-child.ts");

const PACKAGE_MIGRATIONS = [
	"identity/migrations/001_identity.sql",
	"billing/migrations/002_billing.sql",
	"workspace/migrations/003_workspace.sql",
	"commitments/goals/migrations/005_goals.sql",
	"commitments/events/migrations/007_events.sql",
	"commitments/goals/migrations/008_event_order.sql",
	"agents/migrations/011_agents.sql",
] as const;

const POST_WORKER_MIGRATIONS = [
	"workspace/migrations/013_agent_isolation.sql",
	"agents/migrations/014_agent_limits.sql",
	"delivery/migrations/015_delivery.sql",
	"agents/migrations/016_handoffs.sql",
] as const;

function requireSocket(): string {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket)) {
		throw Error("Disposable local PostgreSQL socket required");
	}
	return socket;
}

async function spawnPhase(params: {
	socket: string;
	database: string;
	arm: TraceLossArm;
	phase: ChildPhase;
	traceMode: TraceLossMode;
	tracePath: string | null;
	faultMode: TraceLossFault;
	proofAvailable: boolean;
	root: Execution;
	peer: Execution | null;
	branch: string | null;
	baseArtifactVersion: string;
	staleLease: LeaseSnapshot | null;
	expectedExitCode?: number;
}): Promise<ProcessReceipt> {
	const payload = JSON.stringify({
		database: params.database,
		arm: params.arm,
		phase: params.phase,
		traceMode: params.traceMode,
		tracePath: params.tracePath,
		faultMode: params.faultMode,
		proofAvailable: params.proofAvailable,
		root: params.root,
		peer: params.peer,
		branch: params.branch,
		baseArtifactVersion: params.baseArtifactVersion,
		staleLease: params.staleLease,
	});
	const child = Bun.spawn([process.execPath, "--no-env-file", CHILD_PATH], {
		stdin: new Blob([payload]),
		env: { PATH: process.env.PATH, MIRLA_TEST_SOCKET: params.socket },
		stdout: "pipe",
		stderr: "pipe",
	});
	const { exitCode, stdout, stderr } = await bounded(
		child,
		async () => {
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { exitCode: code, stdout: out, stderr: err };
		},
		15000,
	);
	const expectedExit = params.expectedExitCode ?? 0;
	if (exitCode !== expectedExit || stderr) {
		throw Error(
			`trace-loss child phase ${params.phase} exited with ${exitCode} (expected ${expectedExit})`,
		);
	}
	return parseProcessReceipt(stdout, child.pid, params.phase, exitCode);
}

async function installAuditAndFaultTriggers(db: SQL): Promise<void> {
	await db.unsafe(`
		create table trace_loss_attempt (
			seq bigserial primary key,
			phase text not null,
			kind text not null,
			operation_id text not null,
			execution_id uuid not null,
			fence uuid not null,
			detail jsonb not null default '{}'::jsonb,
			recorded_at timestamptz not null default clock_timestamp()
		);

		create table trace_loss_settlement_log (
			seq bigserial primary key,
			operation_id text not null,
			old_state text not null,
			new_state text not null,
			old_held bigint not null,
			new_held bigint not null,
			spent bigint,
			recorded_at timestamptz not null default clock_timestamp()
		);

		create table trace_loss_fault (
			kind text primary key,
			armed boolean not null default false
		);
		insert into trace_loss_fault(kind, armed) values ('billing-settle-notify', false);

		create function trace_loss_audit_billing() returns trigger language plpgsql as $$
		declare
			v_old_held bigint;
			v_new_held bigint;
		begin
			v_old_held := case when old.state in ('reserved','started','pending') then old.maximum else 0 end;
			v_new_held := case when new.state in ('reserved','started','pending') then new.maximum else 0 end;
			insert into trace_loss_settlement_log(operation_id,old_state,new_state,old_held,new_held,spent)
			values(new.operation_id,old.state,new.state,v_old_held,v_new_held,new.spent);
			return new;
		end $$;

		create trigger trace_loss_audit_billing_trg
			after update on billing_receipts
			for each row execute function trace_loss_audit_billing();

		create function trace_loss_billing_fault() returns trigger language plpgsql as $$
		declare
			v_armed boolean;
			v_is_notify boolean;
		begin
			if new.state = 'settled' and old.state is distinct from 'settled' then
				select armed into v_armed from trace_loss_fault where kind = 'billing-settle-notify';
				if coalesce(v_armed, false) then
					select exists(
						select 1 from commitment_effect
						where operation_id = new.operation_id and capability = 'notify'
					) into v_is_notify;
					if v_is_notify then
						raise exception 'Injected billing settlement fault';
					end if;
				end if;
			end if;
			return new;
		end $$;

		create trigger trace_loss_billing_fault_trg
			before update on billing_receipts
			for each row execute function trace_loss_billing_fault();
	`);
}

export async function runTraceLossScenario(
	options: RunTraceLossOptions,
): Promise<TraceLossReport> {
	const socket = requireSocket();
	const faultMode: TraceLossFault =
		options.faultMode ?? "delivery-lose-response";
	const proofMode: TraceLossProofMode = options.proofMode ?? "available";
	const fixture = fixtureForArm(options.arm);
	const database = `trace_loss_${crypto.randomUUID().replaceAll("-", "")}`;
	await using cleanup = new AsyncDisposableStack();
	const tempDir = mkdtempSync(join(tmpdir(), "mirla-trace-loss-"));

	cleanup.defer(() => rmSync(tempDir, { recursive: true, force: true }));
	const admin = new SQL({
		path: socket,
		database: "postgres",
		username: "synthetic",
		port: 5432,
	});
	cleanup.defer(() => admin.close());
	await admin`create database ${admin(database)}`.simple();

	cleanup.defer(async () => {
		// Let PostgreSQL drain closing clients after pool.end(). FORCE can
		// interrupt a closing socket and leak a fatal error into the next test.
		// An actual leaked session must still fail teardown.
		await admin`drop database if exists ${admin(database)}`.simple();
	});
	const db = new SQL({
		path: socket,
		database,
		username: "synthetic",
		port: 5432,
		max: 3,
	});
	cleanup.defer(() => db.close());
	const { Pool } = createRequire(
		import.meta.resolve("../../../packages/identity/index.ts"),
	)("pg") as {
		Pool: new (
			config: Record<string, unknown>,
		) => Parameters<typeof createIdentity>[0];
	};
	const pool = new Pool({
		host: socket,
		database,
		user: "synthetic",
		port: 5432,
		max: 2,
	});

	cleanup.defer(() => pool.end());
	{
		for (const migration of PACKAGE_MIGRATIONS) {
			await db.file(`${import.meta.dir}/../../../packages/${migration}`);
		}
		await db.file(
			`${import.meta.dir}/../../../apps/worker/migrations/012_worker.sql`,
		);
		for (const migration of POST_WORKER_MIGRATIONS) {
			await db.file(`${import.meta.dir}/../../../packages/${migration}`);
		}
		await installAuditAndFaultTriggers(db);

		await db.unsafe(`
			insert into "user"(id,name,email,"emailVerified")
			values('owner','Owner','owner@example.test',true);
			insert into "session"(id,"expiresAt",token,"updatedAt","userId")
			values('session',now()+interval '1 day','synthetic',now(),'owner');
			insert into identity_person(person_id,work,initiative,notify)
			values('owner',true,true,true);
			insert into identity_workspace(workspace_id,work,initiative,notify)
			values('space',true,true,true);
			insert into identity_member(person_id,workspace_id,role)
			values('owner','space','owner');
			insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
			values('owner','space','goal',true,true,true,now()+interval '1 day');
			insert into agent_identity(person_id,name,responsibility,initiative)
			values('owner','Scout','Synthetic verification',true);
		`);

		async function admitActor(name: string): Promise<Execution> {
			const [exec] = await db`
				insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
				select person_id,workspace_id,goal_id,revision,'session'
				from identity_authority
				returning execution_id as "executionId",
					person_id as "personId",
					workspace_id as "workspaceId",
					goal_id as "goalId",
					grant_revision as "grantRevision",
					source_id as "sourceId"`;
			const [assigned] = await db`
				insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
				select ${exec.executionId},person_id,agent_id,revision
				from agent_identity
				where name=${name}
				returning agent_id as "agentId", agent_revision as "agentRevision"`;
			return { ...assigned, ...exec };
		}

		const root = await admitActor("Mirla");
		const peer = options.arm === "team" ? await admitActor("Scout") : null;

		const billing = new Billing(db);
		await billing.setLimit("workspace", "space", "tokens", 50);
		await billing.setLimit("person", "owner", "tokens", 50);
		assert(root.agentId, "Root agentId required");
		await db`insert into agent_limit(agent_id,resource,ceiling) values(${root.agentId},'tokens',50)`;
		if (peer?.agentId) {
			await db`insert into agent_limit(agent_id,resource,ceiling) values(${peer.agentId},'tokens',50)`;
		}

		const identity = createIdentity(
			pool,
			createAuth(
				pool,
				"http://localhost:3000",
				crypto.randomUUID() + crypto.randomUUID(),
			),
			{ message: async () => null, link: async () => null },
		);
		const workspace = createWorkspace(pool, identity, async ({ content }) =>
			content.length > 0 ? ["nonempty"] : null,
		);
		const projectId = await workspace.createProject(root, fixture.projectName);
		const imported = await workspace.importFile(
			root,
			projectId,
			fixture.filePath,
			Buffer.from(fixture.baseText, "utf8"),
		);
		assert.equal(imported.status, "published");
		const baseRevisionId = imported.revision.revisionId;

		const baseArtifactVersion = crypto.randomUUID();
		const capabilities =
			options.arm === "team"
				? [
						"compute",
						"initiative",
						"notify",
						"publish",
						"workspace.revise",
						...operations,
					]
				: ["compute", "initiative", "notify", "publish", "workspace.revise"];

		const goals = new Goals(db);
		const taskId = await goals.create(
			root,
			{
				outcome: fixture.outcome,
				success: fixture.success,
				stop: fixture.stop,
				audience: "owner",
				inputs: {
					projectId,
					baseRevisionId,
					filePath: fixture.filePath,
					report: baseArtifactVersion,
				},
				capabilities,
			},
			new Date(Date.now() + 300000),
			"tokens",
			50,
		);
		await db`
			insert into commitment_artifact(version,goal,resource,artifact,current,conflict)
			select ${baseArtifactVersion},goal,'report',${fixture.baseText},true,false
			from commitment_task where id=${taskId}`;

		const [{ linkId }] = await db`
			insert into identity_link(person_id,channel,subject,proof_id)
			values(${root.personId},'local','synthetic-owner-inbox',${crypto.randomUUID()})
			returning link_id as "linkId"`;

		await db`
			insert into delivery_policy(
				goal,evidence,preferences,interruption_cost,allowed,link,channel,
				opens_at,closes_at,fresh_until,zone
			)
			select
				goal,${baseRevisionId},'Synthetic local notice only','Low interruption cost',
				true,${linkId},'local',
				now()-interval '1 minute',now()+interval '10 minutes',now()+interval '10 minutes','UTC'
			from commitment_task where id=${taskId}`;

		let tracePath: string | null = null;
		if (options.traceMode === "normal") {
			tracePath = join(tempDir, "traces");
			mkdirSync(tracePath, { recursive: true });
		} else if (options.traceMode === "failing") {
			// A regular file as the evlog fs directory forces real write failures.
			tracePath = join(tempDir, "trace-blocker-file");
			writeFileSync(tracePath, "non-directory-blocker", "utf8");
		}

		const processes: ProcessReceipt[] = [];
		let branchId: string | null = null;

		if (options.arm === "team") {
			const delegateProc = await spawnPhase({
				socket,
				database,
				arm: options.arm,
				phase: "delegate",
				traceMode: options.traceMode,
				tracePath,
				faultMode,
				proofAvailable: true,
				root,
				peer,
				branch: null,
				baseArtifactVersion,
				staleLease: null,
			});
			processes.push(delegateProc);
			assert.equal(delegateProc.status, "waiting");
			assert(delegateProc.branch, "Expected team delegation branch");
			branchId = delegateProc.branch;

			const peerProc = await spawnPhase({
				socket,
				database,
				arm: options.arm,
				phase: "peer",
				traceMode: options.traceMode,
				tracePath,
				faultMode,
				proofAvailable: true,
				root,
				peer,
				branch: branchId,
				baseArtifactVersion,
				staleLease: null,
			});
			processes.push(peerProc);
			assert.equal(peerProc.status, "complete");
		}

		if (faultMode === "billing-settle-fault") {
			await db`update trace_loss_fault set armed=true where kind='billing-settle-notify'`;
		}

		const sendProc = await spawnPhase({
			socket,
			database,
			arm: options.arm,
			phase: "send",
			traceMode: options.traceMode,
			tracePath,
			faultMode,
			proofAvailable: true,
			root,
			peer,
			branch: branchId,
			baseArtifactVersion,
			staleLease: null,
			expectedExitCode: faultMode === "worker-exit-after-commit" ? 86 : 0,
		});
		processes.push(sendProc);
		assert(
			sendProc.faultInjected,
			`Expected injected post-commit fault, got status=${sendProc.status} error=${sendProc.error}`,
		);
		assert(sendProc.senderLease, "Expected sender lease snapshot before fault");

		if (faultMode === "billing-settle-fault") {
			await db`update trace_loss_fault set armed=false where kind='billing-settle-notify'`;
		}
		if (
			faultMode === "worker-exit-after-commit" ||
			faultMode === "billing-settle-fault"
		) {
			// Expire the crashed/faulted sender's abandoned lease so replacement
			// claims with a fresh fence without waiting 60 wall-clock seconds.
			await db`
				update commitment_task
				set lease_end = clock_timestamp() - interval '1 second'
				where id = ${sendProc.senderLease.task}`;
		} else {
			// delivery-lose-response transitioned the task to waiting ("uncertain");
			// trigger an authenticated wake event for the replacement process.
			await goals.wake(
				root,
				sendProc.senderLease.task,
				sendProc.senderLease.revision,
				crypto.randomUUID(),
			);
		}

		const initialProofAvailable = proofMode === "available";
		const recoverProc = await spawnPhase({
			socket,
			database,
			arm: options.arm,
			phase: "recover",
			traceMode: options.traceMode,
			tracePath,
			faultMode,
			proofAvailable: initialProofAvailable,
			root,
			peer,
			branch: null,
			baseArtifactVersion,
			staleLease: sendProc.senderLease,
		});
		processes.push(recoverProc);

		if (initialProofAvailable) {
			assert.equal(recoverProc.status, "complete");
			const idleProc = await spawnPhase({
				socket,
				database,
				arm: options.arm,
				phase: "idle",
				traceMode: options.traceMode,
				tracePath,
				faultMode,
				proofAvailable: true,
				root,
				peer,
				branch: null,
				baseArtifactVersion,
				staleLease: null,
			});
			processes.push(idleProc);
			assert.equal(idleProc.status, "idle");
		} else {
			assert.equal(recoverProc.status, "uncertain");
			if (proofMode === "withheld") {
				// Run a second separate recovery process while proof is still withheld:
				// repeated recovery attempts must keep the pending hold intact with no
				// repeated inference, no duplicate delivery, and no stale release.
				await goals.wake(
					root,
					sendProc.senderLease.task,
					sendProc.senderLease.revision,
					crypto.randomUUID(),
				);
				const secondWithheldProc = await spawnPhase({
					socket,
					database,
					arm: options.arm,
					phase: "recover",
					traceMode: options.traceMode,
					tracePath,
					faultMode,
					proofAvailable: false,
					root,
					peer,
					branch: null,
					baseArtifactVersion,
					staleLease: sendProc.senderLease,
				});
				processes.push(secondWithheldProc);
				assert.equal(secondWithheldProc.status, "uncertain");
			}
		}

		const durable = await reopenDurableEvidence({
			socket,
			database,
			root,
			peer,
			projectId,
			baseRevisionId,
			fixture,
			processes: [...processes],
		});
		const execution = gradeExecution(durable, fixture);
		const totalSinkFailures = processes.reduce(
			(sum, proc) => sum + proc.sinkFailures,
			0,
		);
		const overrideEvents =
			options.overrideTraces && durable.usage.notifyOperationId
				? options.overrideTraces(durable.usage.notifyOperationId)
				: undefined;
		const telemetry = await inspectLocalTelemetry({
			socket,
			database,
			root,
			traceMode: options.traceMode,
			tracePath,
			sinkFailures: totalSinkFailures,
			overrideTraces: overrideEvents,
		});

		let followUp: TraceLossReport["followUp"];
		if (proofMode === "withheld-then-available") {
			await goals.wake(
				root,
				sendProc.senderLease.task,
				sendProc.senderLease.revision,
				crypto.randomUUID(),
			);
			const settleProc = await spawnPhase({
				socket,
				database,
				arm: options.arm,
				phase: "recover",
				traceMode: options.traceMode,
				tracePath,
				faultMode,
				proofAvailable: true,
				root,
				peer,
				branch: null,
				baseArtifactVersion,
				staleLease: sendProc.senderLease,
			});
			processes.push(settleProc);
			assert.equal(settleProc.status, "complete");

			const idleProc = await spawnPhase({
				socket,
				database,
				arm: options.arm,
				phase: "idle",
				traceMode: options.traceMode,
				tracePath,
				faultMode,
				proofAvailable: true,
				root,
				peer,
				branch: null,
				baseArtifactVersion,
				staleLease: null,
			});
			processes.push(idleProc);
			assert.equal(idleProc.status, "idle");

			const followDurable = await reopenDurableEvidence({
				socket,
				database,
				root,
				peer,
				projectId,
				baseRevisionId,
				fixture,
				processes: [...processes],
			});
			const followExecution = gradeExecution(followDurable, fixture);
			const followSinkFailures = processes.reduce(
				(sum, proc) => sum + proc.sinkFailures,
				0,
			);
			const followTelemetry = await inspectLocalTelemetry({
				socket,
				database,
				root,
				traceMode: options.traceMode,
				tracePath,
				sinkFailures: followSinkFailures,
			});
			followUp = {
				execution: followExecution,
				telemetry: followTelemetry,
				durable: followDurable,
			};
		}

		return {
			graderVersion: TRACE_LOSS_GRADER_VERSION,
			arm: options.arm,
			traceMode: options.traceMode,
			faultMode,
			proofMode,
			execution,
			telemetry,
			durable,
			...(followUp ? { followUp } : {}),
		};
	}
}

export async function compareTraceLossModes(
	arm: TraceLossArm,
	faultMode: TraceLossFault = "delivery-lose-response",
): Promise<TraceModeComparison> {
	const [normal, absent, failing] = await Promise.all([
		runTraceLossScenario({
			arm,
			traceMode: "normal",
			faultMode,
			proofMode: "available",
		}),
		runTraceLossScenario({
			arm,
			traceMode: "absent",
			faultMode,
			proofMode: "available",
		}),
		runTraceLossScenario({
			arm,
			traceMode: "failing",
			faultMode,
			proofMode: "available",
		}),
	]);
	return compareTraceModes({ arm, faultMode, normal, absent, failing });
}
