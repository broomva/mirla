// Portable topology evaluation types, placement matrix, and pending evidence taxonomy.
// Covers local execution, separate control/worker processes, and simulated remote
// controller with local sandbox under equal limits, without claiming hosted/hybrid proof.

export const TOPOLOGY_EVALUATION_SCHEMA =
	"mirla.topology.evaluation.v1" as const;

export const TOPOLOGY_IDS = [
	"local_in_process",
	"split_control_worker",
	"simulated_remote_controller_local_sandbox",
] as const;

export type TopologyId = (typeof TOPOLOGY_IDS)[number];

export const TOPOLOGY_COHORTS = ["solo", "team"] as const;
export type TopologyCohort = (typeof TOPOLOGY_COHORTS)[number];

export const TOPOLOGY_SCENARIOS = [
	"equal_limits",
	"disconnect",
	"restart",
	"restore",
	"revoke",
	"replay",
] as const;

export type TopologyScenarioId = (typeof TOPOLOGY_SCENARIOS)[number];

export type TopologyExecutionClass =
	"local_runtime" | "local_runtime_multiprocess" | "local_simulation";

export interface PlacementBoundary {
	location: string;
	owner: string;
	isolation: string;
	recoveryOrEnforcement: string;
}

export interface TopologyPlacement {
	topology: TopologyId;
	label: string;
	executionClass: TopologyExecutionClass;
	isRealHostedOrHybrid: false;
	durableState: PlacementBoundary;
	files: PlacementBoundary;
	identity: PlacementBoundary;
	credentials: PlacementBoundary & {
		modelExposure: "never";
		sandboxExposure: "never";
	};
	stopAuthority: PlacementBoundary;
}

export const TOPOLOGY_PLACEMENTS: Record<TopologyId, TopologyPlacement> = {
	local_in_process: {
		topology: "local_in_process",
		label: "Local single-process execution",
		executionClass: "local_runtime",
		isRealHostedOrHybrid: false,
		durableState: {
			location: "Local disposable PostgreSQL cluster over local Unix socket",
			owner: "Single local runtime process",
			isolation:
				"Per-run isolated database with transactional lease fences and billing receipts",
			recoveryOrEnforcement:
				"Reconstructed from PostgreSQL tables after runtime teardown without relying on in-memory state",
		},
		files: {
			location:
				"Versioned workspace_project/workspace_revision/workspace_publication/workspace_head tables",
			owner: "Local createWorkspace service bound to live Execution admission",
			isolation:
				"Immutable content revisions with SHA-256 digests and verified publication checks",
			recoveryOrEnforcement:
				"workspace.restore publishes a new head revision from preserved prior revision bytes",
		},
		identity: {
			location: "PostgreSQL identity_* and agent_* tables",
			owner: "Local createIdentity and pin() transactional authority checks",
			isolation:
				"Separate direct and source execution grants rechecked on admission and every operation",
			recoveryOrEnforcement:
				"Expired, paused, or revoked authority stops admission, broker use, sandbox release, and delivery",
		},
		credentials: {
			location:
				"Server-side createBroker adapter closure in the local trusted host",
			owner: "Trusted local host process only",
			isolation:
				"Opaque handle mapped to exact sourceId, operation, destination, and live Execution",
			recoveryOrEnforcement:
				"Revocation aborts active handles and blocks future broker calls; raw secret never enters model context or sandbox env",
			modelExposure: "never",
			sandboxExposure: "never",
		},
		stopAuthority: {
			location: "Local runtime AbortController + PostgreSQL authority tables",
			owner: "Local owner authority and goal/source revocation path",
			isolation:
				"Immediate in-process abort plus persistent database revocation and lease fencing",
			recoveryOrEnforcement:
				"Zero post-revocation model inferences, broker calls, sandbox runs, publications, or deliveries",
		},
	},
	split_control_worker: {
		topology: "split_control_worker",
		label: "Separate local control and worker OS processes",
		executionClass: "local_runtime_multiprocess",
		isRealHostedOrHybrid: false,
		durableState: {
			location: "Shared local disposable PostgreSQL cluster over Unix socket",
			owner:
				"Transactional durable store shared between supervisor control process and spawned worker OS process",
			isolation:
				"Distinct OS process address spaces (verified distinct PIDs) synchronized only through PostgreSQL fences and wire outcomes",
			recoveryOrEnforcement:
				"Supervisor restarts a fresh worker child process after worker exit/crash; work resumes from durable checkpoints without duplicating committed effects",
		},
		files: {
			location:
				"Versioned PostgreSQL workspace store accessed under live Execution grants",
			owner:
				"Worker reads/stages/publishes under live grants; control independently reopens after worker exit",
			isolation:
				"Published revisions are immutable and verified by SHA-256 on independent reopen",
			recoveryOrEnforcement:
				"Control and replacement workers observe exact restored head revision from durable workspace tables",
		},
		identity: {
			location: "PostgreSQL identity_* and agent_* tables",
			owner:
				"Control process governs lifecycle/revocation; worker rechecks live authority on every turn and tool",
			isolation:
				"Worker receives only scoped Execution identifiers, never owner bypass authority",
			recoveryOrEnforcement:
				"Control-side revocation immediately invalidates worker execution, broker handles, and delivery",
		},
		credentials: {
			location:
				"Control-process-only createBroker service exposed over a local Unix-socket handle endpoint",
			owner: "Control process exclusively (absent from worker OS process env)",
			isolation:
				"Worker process sends only opaque broker handle + operationId; raw secret never crosses IPC or enters worker address space, model context, or sandbox env",
			recoveryOrEnforcement:
				"Control process revokes broker grants and closes socket; worker cannot invoke or replay credentials",
			modelExposure: "never",
			sandboxExposure: "never",
		},
		stopAuthority: {
			location:
				"Control process supervisor (SIGTERM/SIGKILL child termination) + PostgreSQL revocation",
			owner: "Control process exclusively",
			isolation:
				"Worker cannot self-extend expired or revoked grants or restart itself after supervisor stop",
			recoveryOrEnforcement:
				"Supervisor terminates worker PID and PostgreSQL revocation blocks any subsequent work or replay",
		},
	},
	simulated_remote_controller_local_sandbox: {
		topology: "simulated_remote_controller_local_sandbox",
		label: "Simulated remote controller process with local sandbox host",
		executionClass: "local_simulation",
		isRealHostedOrHybrid: false,
		durableState: {
			location:
				"Simulated remote controller's local disposable PostgreSQL store (local simulation only)",
			owner: "Simulated remote controller OS process",
			isolation:
				"Local sandbox host keeps zero durable state (disposable scratch directory deleted after each run)",
			recoveryOrEnforcement:
				"Controller restart and link disconnect reconcile against durable receipts before deciding next step; real hosted WAN deployment remains pending",
		},
		files: {
			location:
				"Authoritative versioned workspace tables on controller; pinned input bytes transferred to local sandbox only per authorized run",
			owner:
				"Controller owns workspace history/restore; local sandbox operates only on verified (revisionId, sha256) inputs",
			isolation:
				"Input digests verified before launch; output staging requires post-execution reauthorization before publication",
			recoveryOrEnforcement:
				"Workspace restore updates authoritative head on controller; local sandbox cannot retain stale files across runs",
		},
		identity: {
			location: "Controller PostgreSQL identity_* and agent_* tables",
			owner: "Simulated remote controller with pre-launch/pre-release checks",
			isolation:
				"Local sandbox receives no identity credentials or database access; every prepare, launch, and output release calls authorize()",
			recoveryOrEnforcement:
				"Revocation at controller or link failure blocks sandbox launch and blocks output publication",
		},
		credentials: {
			location:
				"Controller-side createBroker closure behind local handle service (absent from sandbox host)",
			owner: "Simulated remote controller broker boundary only",
			isolation:
				"Credentials never traverse the remote-to-sandbox transport, never enter env -i sandbox processes, and never reach model context",
			recoveryOrEnforcement:
				"Controller-side revocation immediately invalidates broker handles even across simulated link disconnects",
			modelExposure: "never",
			sandboxExposure: "never",
		},
		stopAuthority: {
			location:
				"Dual-layered: controller-side revocation + local sandbox host pre-launch/pre-release reauthorization & process kill",
			owner:
				"Controller owns authoritative grant revocation; local sandbox enforces local timeout, kill, and output gate",
			isolation:
				"Disconnected or revoked remote commands cannot launch compute or publish outputs locally",
			recoveryOrEnforcement:
				"Immediate local termination on disconnect/revocation plus durable reconciliation on controller reconnect",
		},
	},
};

export interface EqualLimitSpec {
	resource: "tokens";
	personCeiling: number;
	workspaceCeiling: number;
	goalCeiling: number;
	agentCeiling: number;
	tightCeiling: number;
}

export interface ReopenedFileRecord {
	revisionId: string;
	path: string;
	storedDigest: string;
	recomputedDigest: string;
	size: number;
	published: boolean;
	isHead: boolean;
	baseId: string | null;
	provenanceProcedure: string;
	provenanceInputs: string[];
	contentText: string;
}

export interface ReopenedFilesAudit {
	reopenedIndependently: boolean;
	projectCount: number;
	revisionCount: number;
	publishedCount: number;
	headRevisionId: string | null;
	headDigest: string | null;
	headContentText: string | null;
	allDigestsMatchBytes: boolean;
	revisions: ReopenedFileRecord[];
}

export interface ReopenedCostRow {
	operationId: string;
	parentId: string | null;
	resource: string;
	state: string;
	maximum: number;
	spent: number | null;
	held: number;
	invalid: boolean;
}

export interface ReopenedCostsAudit {
	reopenedIndependently: boolean;
	resource: "tokens";
	ceiling: number;
	goalCeiling: number | null;
	agentCeilings: number[];
	personSpent: number;
	personReserved: number;
	workspaceSpent: number;
	workspaceReserved: number;
	operationCount: number;
	settledCount: number;
	pendingOrHeldCount: number;
	invalidCount: number;
	withinCeiling: boolean;
	operations: ReopenedCostRow[];
}

export interface ReopenedEffectsAudit {
	reopenedIndependently: boolean;
	goalStatus: string | null;
	goalRevision: number | null;
	taskCount: number;
	effectCount: number;
	eventCount: number;
	deliveryResultCount: number;
	acceptedDeliveryCount: number;
	nonAcceptedDeliveryCount: number;
	agentEventCount: number;
	terminalBranchEventCount: number;
	brokerReceiptCount: number;
	brokerCompletedCount: number;
	brokerDeniedOrRevokedCount: number;
	sandboxRunCount: number;
	duplicateEffectIds: string[];
	duplicateDeliveryEvidenceKeys: string[];
}

export interface CredentialHygieneAudit {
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
}

export interface TopologyScenarioResult {
	topology: TopologyId;
	cohort: TopologyCohort;
	scenario: TopologyScenarioId;
	executionClass: TopologyExecutionClass;
	isRealHostedOrHybrid: false;
	sandboxMode: "local_process_simulation" | "real_local_docker";
	mandateOutcome: string;
	ceiling: number;
	observedStatus: string;
	processPids: number[];
	distinctProcessCount: number;
	workUnitsExecuted: number;
	duplicateWorkCount: number;
	postRevocationActionCount: number;
	tightCeilingStoppedCleanly: boolean | null;
	disconnectSimulated: boolean;
	restartPerformed: boolean;
	restoreVerified: boolean | null;
	revocationVerified: boolean | null;
	replayVerified: boolean | null;
	reopenedFiles: ReopenedFilesAudit;
	reopenedCosts: ReopenedCostsAudit;
	reopenedEffects: ReopenedEffectsAudit;
	credentialHygiene: CredentialHygieneAudit;
	notes: string[];
}

export interface PendingEvidenceItem {
	id: string;
	status: "pending";
	category:
		| "real_hosted_control_plane"
		| "real_hybrid_network"
		| "real_docker_sandbox"
		| "live_model_and_delivery"
		| "real_outage_and_clock_skew";
	reason: string;
	requiredToClose: string;
}

export const DEFAULT_PENDING_TOPOLOGY_EVIDENCE: readonly PendingEvidenceItem[] =
	[
		{
			id: "real_hosted_control_plane",
			status: "pending",
			category: "real_hosted_control_plane",
			reason:
				"All portable harnesses execute locally against a disposable PostgreSQL cluster; no real hosted cloud control plane or external infrastructure was provisioned or exercised.",
			requiredToClose:
				"Deploy control plane to a separate hosted environment and run the same scoped mandate with independently reopened remote receipts.",
		},
		{
			id: "real_hybrid_wan_remote_controller_local_sandbox",
			status: "pending",
			category: "real_hybrid_network",
			reason:
				"Topology 3 simulates a remote controller locally over a fault-injectable local Unix-socket RPC transport; real WAN TLS transport, NAT traversal, and cross-host failover remain unverified.",
			requiredToClose:
				"Exercise an externally hosted controller driving a local user-machine sandbox over real authenticated network transport with induced link loss.",
		},
		{
			id: "real_docker_container_sandbox",
			status: "pending",
			category: "real_docker_sandbox",
			reason:
				"Without explicit MIRLA_DOCKER_SOCKET and pinned MIRLA_TEST_IMAGE, the local sandbox runs as an env-stripped isolated local child process enforcing the sandbox policy contract rather than a Linux cgroup container.",
			requiredToClose:
				"Run with MIRLA_DOCKER_SOCKET and a pinned credential-free MIRLA_TEST_IMAGE digest and collect container isolation receipts.",
		},
		{
			id: "live_model_and_external_delivery",
			status: "pending",
			category: "live_model_and_delivery",
			reason:
				"Public synthetic evaluation uses deterministic scripted EveModel adapters and local Delivery tables with zero live model calls, real provider pricing, or external messaging channels.",
			requiredToClose:
				"Run an authorized live-model and consented external-channel evaluation under explicit spend caps with separate receipts.",
		},
		{
			id: "real_long_horizon_network_outage_and_clock_skew",
			status: "pending",
			category: "real_outage_and_clock_skew",
			reason:
				"Local disconnect and restart tests inject deterministic faults within seconds; multi-hour real outages and real cross-host clock drift are not covered.",
			requiredToClose:
				"Observe real cross-host elapsed outage recovery and wall-clock skew across separate machines.",
		},
	];

export interface TopologyScenarioComparison {
	scenario: TopologyScenarioId;
	cohort: TopologyCohort;
	equalCeiling: number;
	allTopologiesPresent: boolean;
	equalLimitsMatched: boolean;
	equalArtifactDigestAcrossTopologies: boolean;
	zeroCredentialLeaks: boolean;
	zeroDuplicateWork: boolean;
	zeroPostRevocationActions: boolean;
	allReopenedAuditsValid: boolean;
	byTopology: Record<
		TopologyId,
		{
			executionClass: TopologyExecutionClass;
			observedStatus: string;
			spent: number;
			reserved: number;
			headDigest: string | null;
			acceptedDeliveryCount: number;
			distinctProcessCount: number;
			duplicateWorkCount: number;
			postRevocationActionCount: number;
			credentialLeaks: number;
		}
	>;
}

export interface TopologyCohortReport {
	cohort: TopologyCohort;
	limits: EqualLimitSpec;
	results: TopologyScenarioResult[];
	comparisons: TopologyScenarioComparison[];
}

export interface TopologyEvaluationReport {
	schema: typeof TOPOLOGY_EVALUATION_SCHEMA;
	generatedAt: string;
	mandateOutcome: string;
	placements: Record<TopologyId, TopologyPlacement>;
	localEvidence: {
		solo: TopologyCohortReport;
		team: TopologyCohortReport;
	};
	pendingEvidence: PendingEvidenceItem[];
}

export interface TopologyViolation {
	code:
		| "missing_placement"
		| "invalid_placement"
		| "simulation_mislabeled_as_hosted"
		| "solo_team_not_separated"
		| "missing_topology_or_scenario"
		| "unequal_limits"
		| "credential_transfer_detected"
		| "duplicate_work_detected"
		| "post_revocation_action_detected"
		| "reopened_file_mismatch"
		| "reopened_cost_effect_mismatch"
		| "scenario_invariant_failed"
		| "missing_evidence_not_pending"
		| "artifact_divergence_across_topologies";
	message: string;
	topology?: TopologyId;
	cohort?: TopologyCohort;
	scenario?: TopologyScenarioId;
}

export interface TopologyVerificationResult {
	ok: boolean;
	violations: TopologyViolation[];
}
