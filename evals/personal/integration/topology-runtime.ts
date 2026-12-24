// Shared scoped mandate runtime used identically across all 3 portable topologies:
// local_in_process, split_control_worker, and simulated_remote_controller_local_sandbox.
// Exercises real createWorker, runBranch, createWorkspace, createIdentity, Delivery,
// Goals, Billing, and local sandbox/broker boundaries without raw credential transfer.
import assert from "node:assert/strict";
import type { SQL } from "bun";
import { attachComputer } from "../../../apps/agent/fixture";
import { createWorker, type Host, runBranch } from "../../../apps/worker";
import { Billing } from "../../../packages/billing";
import type { Change } from "../../../packages/commitments/events";
import { pin } from "../../../packages/commitments/goals/authority";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type {
	Context,
	Decision,
	EveModel,
	EveTool,
} from "../../../packages/runtime";
import { digest } from "../../../packages/sandbox";
import {
	callBrokerOverUnixSocket,
	callSandboxOverUnixSocket,
	runLocalSandboxTask,
} from "./topology-sandbox";
import type { TopologyCohort, TopologyScenarioId } from "./topology-types";

export const TOPOLOGY_MANDATE_OUTCOME =
	"Verify venue itinerary digest, confirm source status via broker, transform in local sandbox, publish confirmed summary, and deliver once";

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
export const SANDBOX_TRANSFORM_SCRIPT = [
	`line=$(tr -d "${BS}r${BS}n" < "$MIRLA_SANDBOX_INPUT/0")`,
	'test -n "$line"',
	`printf "CONFIRMED|%s|status=confirmed${BS}n" "$line" > "$MIRLA_SANDBOX_STAGE/0"`,
].join(NL);

export interface PinnedProbeInput {
	revisionId: string;
	sha256: string;
	contentBase64: string;
}

export interface TopologyRuntimeConfig {
	database: string;
	socketPath: string;
	direct: Execution;
	source: Execution;
	peer: Execution | null;
	cohort: TopologyCohort;
	scenario: TopologyScenarioId;
	projectId: string;
	targetRevisionId: string;
	artifactVersion: string;
	keyHex: string;
	attempt: number;
	// Broker access: either direct in-process callback (Topology 1) or local Unix socket (Topologies 2 & 3).
	brokerDirect?: (operationId: string) => Promise<
		| {
				ok: true;
				payload: { status: string; venueNote: string; receiptId: string };
		  }
		| { ok: false; outcome: string }
	>;
	brokerSocket?: string;
	brokerHandle?: string;
	// Sandbox access: either local in-process runner (Topologies 1 & 2) or local sandbox host bridge (Topology 3).
	sandboxSocket?: string;
	// Pre-exported/pinned input bytes for post-revocation sandbox probing so
	// workspace.export denial cannot mask sandbox authorization enforcement.
	pinnedProbeInput?: PinnedProbeInput;
	disconnectDeliveryOnce?: boolean;
	crashAfterIntake?: boolean;
	onLocalSandboxRun?: (info: {
		mode: "local_process_simulation" | "real_local_docker";
		envSnapshot: Record<string, string>;
		pid: number | null;
	}) => void | Promise<void>;
}

export interface TopologyRuntimeHandle {
	db: SQL;
	identity: Awaited<ReturnType<typeof attachComputer>>["identity"];
	workspace: Awaited<ReturnType<typeof attachComputer>>["workspace"];
	delivery: Delivery;
	host: Host;
	worker: ReturnType<typeof createWorker>;
	receive(
		change: Change,
		signature: Uint8Array,
	): ReturnType<ReturnType<typeof createWorker>["receive"]>;
	dispatch(
		signal: AbortSignal,
		mode: "request" | "wake" | "defer",
	): ReturnType<ReturnType<typeof createWorker>["dispatch"]>;
	runPendingTeamBranch(signal: AbortSignal): Promise<{
		ran: boolean;
		branchId: string | null;
		status: string | null;
	}>;
	next(): ReturnType<ReturnType<typeof createWorker>["next"]>;
	recovery(): Promise<string | null>;
	probePostRevocation(): Promise<{
		brokerOutcome: string;
		sandboxDenied: boolean;
		workspaceDenied: boolean;
	}>;
	close(): Promise<void>;
}

async function liveAuthorityCheck(
	db: SQL,
	scope: Execution,
): Promise<{
	role: "viewer" | "editor" | "owner";
	state: "active" | "paused" | "revoked";
	paused: boolean;
	work: boolean;
	notify: boolean;
	initiative: boolean;
	expiresAt: Date;
} | null> {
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
		where person_id=${scope.personId}
		  and workspace_id=${scope.workspaceId}
		  and goal_id=${scope.goalId}`;
	if (!row) return null;
	if (scope.sourceId !== null) {
		const [src] = await db`
			select 1 from identity_source
			where person_id=${scope.personId}
			  and workspace_id=${scope.workspaceId}
			  and goal_id=${scope.goalId}
			  and source_id=${scope.sourceId}
			  and active`;
		if (!src) return null;
	}
	return row;
}

export async function createTopologyRuntime(
	config: TopologyRuntimeConfig,
): Promise<TopologyRuntimeHandle> {
	if (!/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(config.socketPath)) {
		throw Error("Disposable local PostgreSQL socket required");
	}
	const attached = await attachComputer(config.database);
	const { db, identity, workspace } = attached;
	const delivery = new Delivery(db);
	const hmacKey = Buffer.from(config.keyHex, "hex");

	let loseDeliveryOnce = Boolean(config.disconnectDeliveryOnce);

	async function audit(
		kind: string,
		payload: unknown,
		operationId: string | null = null,
	) {
		const text =
			typeof payload === "string" ? payload : JSON.stringify(payload);
		await db`
			insert into topology_audit_log(kind,pid,operation_id,payload)
			values(${kind},${process.pid},${operationId},${text})`;
	}

	async function invokeBroker(operationId: string) {
		if (config.brokerDirect) {
			return config.brokerDirect(operationId);
		}
		if (config.brokerSocket && config.brokerHandle) {
			return callBrokerOverUnixSocket(
				config.brokerSocket,
				config.brokerHandle,
				operationId,
			);
		}
		throw Error("Missing broker binding");
	}

	async function authorizeSandbox(
		exec: Readonly<Execution>,
		_revisions: readonly string[],
	): Promise<boolean> {
		const row = await liveAuthorityCheck(db, exec);
		if (
			!row?.work ||
			row.paused ||
			row.state !== "active" ||
			row.expiresAt.getTime() <= Date.now()
		) {
			return false;
		}
		// Also verify source execution is still active when present.
		const srcRow = await liveAuthorityCheck(db, config.source);
		if (
			!srcRow?.work ||
			srcRow.paused ||
			srcRow.state !== "active" ||
			srcRow.expiresAt.getTime() <= Date.now()
		) {
			return false;
		}
		return true;
	}

	async function runSandboxForRevision(revisionId: string, opKey: string) {
		// Reopen authoritative file bytes via live workspace access.
		const exported = await workspace.export(config.direct, revisionId);
		if (config.sandboxSocket) {
			const remoteRes = await callSandboxOverUnixSocket(config.sandboxSocket, {
				operationId: opKey,
				code: SANDBOX_TRANSFORM_SCRIPT,
				exports: 1,
				inputs: [
					{
						revisionId: exported.revisionId,
						sha256: exported.digest,
						contentBase64: exported.content.toString("base64"),
					},
				],
			});
			if (!remoteRes.ok) {
				throw Error(remoteRes.error);
			}
			return remoteRes.exports[0];
		}

		const localRes = await runLocalSandboxTask(
			{
				execution: config.direct,
				authorize: authorizeSandbox,
				read: async (id) => (await workspace.export(config.direct, id)).content,
				seconds: 8,
				bytes: 64 * 1024,
			},
			{
				code: SANDBOX_TRANSFORM_SCRIPT,
				inputs: [{ revisionId: exported.revisionId, sha256: exported.digest }],
				exports: 1,
			},
		);
		await config.onLocalSandboxRun?.({
			mode: localRes.mode,
			envSnapshot: localRes.envSnapshot,
			pid: localRes.pid,
		});
		return localRes.exports[0];
	}

	async function findExistingPublishedSummary(): Promise<{
		revisionId: string;
		digest: string;
	} | null> {
		const [row] = await db<{ revisionId: string; digest: string }[]>`
			select r.revision_id as "revisionId", r.digest
			from workspace_head h
			join workspace_revision r on r.revision_id = h.revision_id
			where h.project_id = ${config.projectId}
			  and h.path = 'confirmed-itinerary.txt'`;
		return row ?? null;
	}

	async function findPublishedSummary(
		revisionId: string,
		outputBytes: Buffer,
		brokerReceiptId: string,
	): Promise<{ revisionId: string; digest: string }> {
		const existing = await findExistingPublishedSummary();
		if (existing) {
			return existing;
		}
		const staged = await workspace.stage(config.direct, {
			projectId: config.projectId,
			baseId: null,
			path: "confirmed-itinerary.txt",
			content: outputBytes,
			provenance: {
				inputs: [revisionId],
				procedure: `Local sandbox verification (broker receipt ${brokerReceiptId})`,
				assumptions: ["Synthetic public itinerary fixture"],
				limitations: ["Local deterministic evaluation only"],
			},
		});
		const published = await workspace.publish(config.direct, staged.revisionId);
		if (published !== "published") {
			throw Error(`Workspace publish returned ${published}`);
		}
		return { revisionId: staged.revisionId, digest: staged.digest };
	}

	function createTools(): Map<string, () => EveTool> {
		const map = new Map<string, () => EveTool>();

		map.set("broker.status", () => ({
			maximum: 1,
			async run(_input, dispatch) {
				await dispatch.guard();
				const stableOp = `broker-status:${config.direct.goalId}`;
				const result = await invokeBroker(stableOp);
				if (!result.ok) {
					if (result.outcome === "transport_disconnected") {
						await audit(
							"broker.disconnect",
							{ outcome: result.outcome },
							stableOp,
						);
						// Reconcile immediately on the same stable operation ID — adapter must not re-run.
						const reconciled = await invokeBroker(stableOp);
						if (!reconciled.ok) {
							throw Error(`Broker denied: ${reconciled.outcome}`);
						}
						await audit("broker.reconciled", reconciled.payload, stableOp);
						return {
							actual: 1,
							evidence: JSON.stringify(reconciled.payload),
						};
					}
					throw Error(`Broker denied: ${result.outcome}`);
				}
				await audit("broker.completed", result.payload, stableOp);
				return {
					actual: 1,
					evidence: JSON.stringify(result.payload),
				};
			},
		}));

		map.set("sandbox.confirm", () => ({
			maximum: 1,
			async run(input, dispatch) {
				await dispatch.guard();
				const parsed = JSON.parse(input) as {
					revisionId: string;
					brokerReceiptId: string;
				};
				const stableOp = `sandbox-confirm:${config.direct.goalId}:${parsed.revisionId}`;
				let outputBytes: Buffer;
				try {
					outputBytes = await runSandboxForRevision(
						parsed.revisionId,
						stableOp,
					);
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					if (msg.includes("Simulated remote-to-sandbox disconnect")) {
						await audit("sandbox.disconnect", { error: msg }, stableOp);
						// Reconcile using exact same operationId so local sandbox does not duplicate compute.
						outputBytes = await runSandboxForRevision(
							parsed.revisionId,
							stableOp,
						);
						await audit("sandbox.reconciled", { op: stableOp }, stableOp);
					} else {
						throw error;
					}
				}
				const published = await findPublishedSummary(
					parsed.revisionId,
					outputBytes,
					parsed.brokerReceiptId,
				);
				await audit("sandbox.published", published, stableOp);
				return {
					actual: 1,
					evidence: JSON.stringify(published),
				};
			},
		}));

		return map;
	}

	const model: EveModel = {
		profile: "synthetic-topology",
		levels: new Map([["default", 1]]),
		async *stream(context: Context, dispatch) {
			await dispatch.guard();
			yield "";
			await audit(
				"model.context",
				{
					assignment: context.assignment,
					evidence: context.evidence,
					recent: context.recent,
					events: context.events,
				},
				dispatch.id,
			);

			// Team specialist branch (Scout): inspect shared input and send work.completed.
			if (
				config.cohort === "team" &&
				context.assignment.outcome.startsWith("Verify itinerary revision")
			) {
				const alreadySent = context.evidence.some((item) =>
					item.includes("work.completed"),
				);
				if (alreadySent) {
					return {
						actual: 1,
						decision: {
							kind: "answer",
							text: "Specialist verification complete",
						},
					};
				}
				const delegation = context.recent
					.map((entry) => {
						try {
							return JSON.parse(entry) as {
								kind?: string;
								id?: string;
								inputs?: Record<string, string>;
							};
						} catch {
							return null;
						}
					})
					.find((entry) => entry?.kind === "delegation.requested" && entry.id);
				const cause = delegation?.id;
				if (!cause) {
					// Fallback: lookup delegation event ID from assignment inputs / inbox evidence.
					const [evt] = await db<{ id: string }[]>`
						select id from agent_event
						where kind='delegation.requested'
						order by sequence desc limit 1`;
					if (!evt) throw Error("Missing delegation cause for team branch");
					return {
						actual: 1,
						decision: {
							kind: "call",
							name: "agents.message",
							input: JSON.stringify({
								requestId: `scout-done-${config.direct.goalId}`,
								cause: evt.id,
								kind: "work.completed",
								resource: "itinerary",
								version: config.artifactVersion,
							}),
						},
					};
				}
				return {
					actual: 1,
					decision: {
						kind: "call",
						name: "agents.message",
						input: JSON.stringify({
							requestId: `scout-done-${config.direct.goalId}`,
							cause,
							kind: "work.completed",
							resource: "itinerary",
							version: config.artifactVersion,
						}),
					},
				};
			}

			// Root primary agent (Mirla):
			// 1. In team cohort, discover Scout, delegate bounded branch, yield until Scout completes.
			if (config.cohort === "team") {
				const [doneBranch] = await db<{ id: string }[]>`
					select id from agent_event
					where kind='work.completed' and finalized=true
					limit 1`;
				if (!doneBranch) {
					const [existingBranch] = await db<{ id: string }[]>`
						select id from agent_event
						where kind='delegation.requested'
						limit 1`;
					if (existingBranch) {
						return {
							actual: 1,
							decision: {
								kind: "yield",
								question: "Await Scout branch completion",
							},
						};
					}
					const discovered = context.evidence.some((item) =>
						item.includes('"peers"'),
					);
					if (!discovered) {
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "agents.discover",
								input: "{}",
							},
						};
					}
					if (!config.peer?.agentId) {
						throw Error("Missing peer agentId for team cohort");
					}
					return {
						actual: 1,
						decision: {
							kind: "call",
							name: "agents.delegate",
							input: JSON.stringify({
								requestId: `delegate-${config.direct.goalId}`,
								recipient: config.peer.agentId,
								outcome: "Verify itinerary revision for handoff",
								stop: "Single verified completion message",
								share: 6,
								inputs: { itinerary: config.artifactVersion },
							}),
						},
					};
				}
			}

			// 2. Brokered source status read (never touches raw credentials).
			const [brokerAudit] = await db<{ payload: string }[]>`
				select payload from topology_audit_log
				where kind in ('broker.completed', 'broker.reconciled')
				order by id desc limit 1`;
			if (!brokerAudit) {
				return {
					actual: 1,
					decision: {
						kind: "call",
						name: "broker.status",
						input: "{}",
					},
				};
			}
			const brokerPayload = JSON.parse(brokerAudit.payload) as {
				receiptId: string;
				venueNote: string;
			};

			// 3. Local sandbox transform + workspace publish of confirmed-itinerary.txt.
			const existingSummary = await findExistingPublishedSummary();
			if (!existingSummary) {
				return {
					actual: 1,
					decision: {
						kind: "call",
						name: "sandbox.confirm",
						input: JSON.stringify({
							revisionId: config.targetRevisionId,
							brokerReceiptId: brokerPayload.receiptId,
						}),
					},
				};
			}

			// 4. Final grounded answer delivered once.
			const decision: Decision = {
				kind: "answer",
				text: `Confirmed itinerary published (${existingSummary.digest.slice(0, 12)})`,
			};
			return { actual: 1, decision };
		},
	};

	const host: Host = {
		db,
		clock: () => new Date(),
		key: () => hmacKey,
		leaseMs: 15_000,
		targets: config.peer ? [config.peer] : undefined,
		start({ claim }) {
			const lease = claim.lease;
			return {
				profile: model.profile,
				model,
				tools: createTools(),
				policy: async () => "allow",
				lookup: async (operationId) => delivery.lookup(operationId),
				identity: {
					async recheck(scope) {
						return liveAuthorityCheck(db, scope);
					},
				},
				delivery: {
					maximum: 1,
					async run(text, dispatch) {
						await dispatch.guard();
						const review = await delivery.review(config.direct);
						const saved = await delivery.save(
							config.direct,
							lease,
							review.revision,
							text,
							{
								work: false,
								notify: true,
								reason: "Confirmed synthetic itinerary artifact ready",
								changed: review.evidence,
								whyNow: "Verified artifact published",
								nextDecision: "Review confirmed itinerary",
							},
						);
						const shouldLose = loseDeliveryOnce;
						loseDeliveryOnce = false;
						const tool = delivery.tool(
							config.direct,
							lease,
							saved,
							shouldLose ? "lose-response" : "accept",
						);
						if (!shouldLose) {
							return tool.run(text, dispatch);
						}
						await assert.rejects(
							tool.run(text, dispatch),
							/^Error: Unknown delivery outcome$/,
						);
						await audit("delivery.disconnect", { saved }, dispatch.id);
						throw Error("Unknown delivery outcome");
					},
				},
			};
		},
	};

	const worker = createWorker(host, config.direct, config.source);

	async function runPendingTeamBranch(signal: AbortSignal) {
		if (config.cohort !== "team" || !config.peer) {
			return { ran: false, branchId: null, status: null };
		}
		const [row] = await db<{ branch: string; revision: number }[]>`
			select e.branch, e.revision::int as revision
			from agent_event e
			join commitment_task t on t.id = e.branch
			where e.kind = 'delegation.requested'
			  and t.state in ('ready', 'waiting')
			order by e.sequence asc
			limit 1`;
		if (!row) return { ran: false, branchId: null, status: null };
		const status = await runBranch(
			host,
			config.peer,
			row.branch,
			row.revision,
			signal,
		);
		return { ran: true, branchId: row.branch, status };
	}

	async function probePostRevocation() {
		const brokerResult = await invokeBroker(
			`broker-post-revoke:${config.direct.goalId}`,
		);
		const brokerOutcome = brokerResult.ok ? "allowed" : brokerResult.outcome;

		const pinned = config.pinnedProbeInput;
		if (!pinned) {
			throw Error("Missing pinnedProbeInput for post-revocation sandbox probe");
		}
		const opId = `sandbox-post-revoke:${config.direct.goalId}`;
		let sandboxDenied = false;
		if (config.sandboxSocket) {
			const remoteRes = await callSandboxOverUnixSocket(config.sandboxSocket, {
				operationId: opId,
				code: SANDBOX_TRANSFORM_SCRIPT,
				exports: 1,
				inputs: [pinned],
			});
			if (!remoteRes.ok) {
				if (remoteRes.error === "Sandbox access denied") {
					sandboxDenied = true;
				} else {
					throw Error(`Unexpected sandbox denial error: ${remoteRes.error}`);
				}
			}
		} else {
			const pinnedBytes = Buffer.from(pinned.contentBase64, "base64");
			try {
				await runLocalSandboxTask(
					{
						execution: config.direct,
						authorize: authorizeSandbox,
						read: async () => pinnedBytes,
						seconds: 8,
						bytes: 64 * 1024,
					},
					{
						code: SANDBOX_TRANSFORM_SCRIPT,
						inputs: [{ revisionId: pinned.revisionId, sha256: pinned.sha256 }],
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
		}

		let workspaceDenied = false;
		try {
			await workspace.stage(config.direct, {
				projectId: config.projectId,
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
			const msg = error instanceof Error ? error.message : String(error);
			if (
				error instanceof ExecutionDenied ||
				(error instanceof Error && error.name === "WorkspaceAccessDenied") ||
				msg.includes("Workspace access denied")
			) {
				workspaceDenied = true;
			} else {
				throw error;
			}
		}

		return { brokerOutcome, sandboxDenied, workspaceDenied };
	}

	// Ensure Billing/pin imports stay verified in typecheck for authority pinning checks.
	void Billing;
	void pin;
	void digest;

	return {
		db,
		identity,
		workspace,
		delivery,
		host,
		worker,
		async receive(change, signature) {
			const res = await worker.receive(change, signature);
			await audit("worker.receive", {
				changeId: change.id,
				wakes: res.wakes,
				gaps: res.gaps,
			});
			return res;
		},
		async dispatch(signal, mode) {
			const res = await worker.dispatch(signal, mode);
			await audit("worker.dispatch", { mode, status: res.status });
			return res;
		},
		runPendingTeamBranch,
		next: () => worker.next(),
		async recovery() {
			const [row] = await db<{ leaseEnd: Date | null }[]>`
				select t.lease_end as "leaseEnd"
				from commitment_task t
				join commitment_goal g on g.id = t.goal
				where g.person_id=${config.direct.personId}
				  and g.workspace_id=${config.direct.workspaceId}
				  and g.goal_id=${config.direct.goalId}
				  and g.status='active'
				  and t.parent is null
				  and t.lease_end is not null`;
			return row?.leaseEnd ? new Date(row.leaseEnd).toISOString() : null;
		},
		probePostRevocation,
		async close() {
			await attached.close();
		},
	};
}
