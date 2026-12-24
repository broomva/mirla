import type { createIdentity, Execution } from "../../identity";

type Identity = Pick<ReturnType<typeof createIdentity>, "recheck">;
type Operation = "connector.read" | "package.fetch";

export interface Request {
	handle: string;
	operation: Operation;
	destination: string;
}

// Trusted server configuration. The adapter owns the credential and exact
// route. No worker-provided URL, headers or arguments reach the transport.
export interface Approval {
	sourceId: string;
	operation: Operation;
	destination: string;
	expiresAt: number;
	signal: AbortSignal;
	run: (
		receiptId: string,
		signal: AbortSignal,
		operationId: string,
	) => Promise<unknown>;
}

export interface Receipt {
	id: string;
	operation: Operation | null;
	outcome: "completed" | "denied" | "expired" | "revoked" | "failed";
}

interface Grant extends Approval {
	execution: Execution;
	revoke: () => void;
}

function matches(a: Execution, b: Execution) {
	return (
		a.executionId === b.executionId &&
		a.personId === b.personId &&
		a.agentId === b.agentId &&
		a.agentRevision === b.agentRevision &&
		a.workspaceId === b.workspaceId &&
		a.goalId === b.goalId &&
		a.sourceId === b.sourceId &&
		a.grantRevision === b.grantRevision
	);
}

export function createBroker(
	identity: Identity,
	record: (receipt: Readonly<Receipt>) => void | Promise<void>,
	now = Date.now,
) {
	const grants = new Map<string, Grant>();

	async function authorized(execution: Execution, expiresAt: number) {
		try {
			const authority = await identity.recheck(execution);
			return (
				authority?.work === true &&
				authority.state === "active" &&
				authority.paused === false &&
				(authority.role === "editor" || authority.role === "owner") &&
				authority.expiresAt instanceof Date &&
				Date.prototype.getTime.call(authority.expiresAt) >= expiresAt &&
				authority.expiresAt.getTime() > now()
			);
		} catch {
			return false;
		}
	}

	// Only trusted provisioning may issue grants. Both registries and
	// connectors require a source-specific identity execution.
	async function issue(context: Execution, approval: Approval) {
		const execution = Object.freeze({ ...context });
		const { sourceId, operation, destination, expiresAt, signal, run } =
			approval;
		if (
			!execution.sourceId ||
			sourceId !== execution.sourceId ||
			!destination.trim() ||
			(operation !== "connector.read" && operation !== "package.fetch") ||
			!Number.isSafeInteger(expiresAt) ||
			signal.aborted ||
			!(await authorized(execution, expiresAt)) ||
			signal.aborted ||
			expiresAt <= now()
		)
			return null;

		const handle = crypto.randomUUID();
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		function scheduleExpiry() {
			const remaining = expiresAt - now();
			if (remaining <= 0) return revoke();
			timer = setTimeout(scheduleExpiry, Math.min(remaining, 2_147_483_647));
			timer.unref();
		}
		function revoke() {
			clearTimeout(timer);
			grants.delete(handle);
			signal.removeEventListener("abort", revoke);
			controller.abort();
		}
		signal.addEventListener("abort", revoke, { once: true });
		grants.set(handle, {
			sourceId,
			execution,
			operation,
			destination,
			expiresAt,
			run,
			signal: controller.signal,
			revoke,
		});
		scheduleExpiry();
		return grants.has(handle) ? handle : null;
	}

	// Context comes from the authenticated worker channel, never the request.
	async function use(
		context: Execution,
		request: Request,
		dispatch?: { id: string; signal: AbortSignal },
	): Promise<Receipt> {
		const id = crypto.randomUUID();
		const grant = grants.get(request.handle);
		const operationId = dispatch === undefined ? id : dispatch?.id;
		const cancellation = dispatch?.signal;
		let operation: Operation | null = null;
		async function finish(outcome: Receipt["outcome"]) {
			const receipt = Object.freeze({ id, operation, outcome });
			try {
				await record(receipt);
			} catch {
				throw new Error("Broker receipt unavailable");
			}
			return receipt;
		}
		if (
			!grant ||
			typeof operationId !== "string" ||
			!operationId.trim() ||
			(dispatch !== undefined && !(cancellation instanceof AbortSignal)) ||
			!matches(context, grant.execution) ||
			request.operation !== grant.operation ||
			request.destination !== grant.destination
		)
			return finish("denied");
		operation = grant.operation;

		const blocked = (allowed: boolean, beforeDispatch = false) => {
			if (now() >= grant.expiresAt) {
				grant.revoke();
				return finish(beforeDispatch ? "denied" : "expired");
			}
			if (!allowed || grant.signal.aborted) {
				grant.revoke();
				return finish(beforeDispatch ? "denied" : "revoked");
			}
		};
		if (cancellation?.aborted) return finish("denied");
		const denial = blocked(
			await authorized(grant.execution, grant.expiresAt),
			dispatch !== undefined,
		);
		if (denial) return denial;
		// Cancellation may arrive during authorization. No adapter ran yet.
		if (cancellation?.aborted) return finish("denied");
		let outcome: Receipt["outcome"] = "completed";
		try {
			const signal = cancellation
				? AbortSignal.any([grant.signal, cancellation])
				: grant.signal;
			signal.throwIfAborted();
			const { run } = grant;
			await run(id, signal, operationId);
			signal.throwIfAborted();
		} catch {
			outcome = "failed";
		}
		return (
			blocked(await authorized(grant.execution, grant.expiresAt)) ??
			finish(outcome)
		);
	}

	async function current(execution: Execution, expiresAt: number) {
		return (await authorized(execution, expiresAt)) && expiresAt > now();
	}
	return { issue, use, current };
}

export {
	type AuthorizationCallbackInput,
	type AuthorizationRequestPlan,
	computePkceS256Challenge,
	createMcpOAuthCustody,
	DEFAULT_MAX_RESPONSE_BYTES,
	DEFAULT_MCP_PROTOCOL_VERSION,
	DEFAULT_PENDING_AUTH_TTL_MS,
	type DeniedOutcome,
	type DiscoverMetadataInput,
	type DiscoveryMetadata,
	defaultResponseInspector,
	type GrantSummary,
	generateOAuthState,
	generatePkceCodeVerifier,
	type McpOAuthCustodyOptions,
	type McpOAuthOutcome,
	type McpOAuthReason,
	type McpRpcMethod,
	type NormalizedTrustedIssuer,
	type OpaqueWorkerSurface,
	type RegisterClientInput,
	type RegisteredClientSummary,
	type ResponseInspectionDecision,
	type ResponseInspectionInput,
	type ResponseInspector,
	type ResponseWithholdDetail,
	type ScopedMcpOperationSpec,
	type StartAuthorizationInput,
	type TokenEndpointAuthMethod,
	type TrustedMcpIssuerConfig,
	type VerifiedAuthorizationServerMetadata,
	type VerifiedProtectedResourceMetadata,
	validateTrustedIssuerConfig,
	type WorkerCallResult,
	type WorkerMcpOutcome,
	type WorkerOperationHandle,
	type WorkerSurfaceOptions,
} from "./mcp-oauth";
export {
	ABSOLUTE_MIN_SECRET_BYTES,
	type CleanInspectionSummary,
	type CredentialMaterial,
	createResponseFilter,
	DEFAULT_DECOMPRESSION_RATIO_GRACE_BYTES,
	DEFAULT_MAX_DECODED_BYTES,
	DEFAULT_MAX_DECOMPRESSION_RATIO,
	DEFAULT_MAX_ENCODING_CHAIN_LENGTH,
	DEFAULT_MAX_HEADER_BYTES,
	DEFAULT_MAX_HEADER_COUNT,
	DEFAULT_MAX_WIRE_BYTES,
	DEFAULT_MIN_SECRET_BYTES,
	DEFAULT_STAGING_FILE_PREFIX,
	type DegenerateSecretPolicy,
	inspectStagedResponse,
	type MatchLocation,
	type MatchRepresentation,
	type ProviderEffectMeta,
	type ReleaseReceipt,
	type ReleaseRecheck,
	type ReleaseRecheckContext,
	type ReleaseRecheckDecision,
	type ReleaseScope,
	type ReopenStagingResult,
	type ResponseBodyInput,
	type ResponseFilter,
	type ResponseFilterOptions,
	type ResponseFilterResult,
	type ResponseHeadersInput,
	type ResponseLimits,
	type ResponseReleased,
	type ResponseWithheld,
	ResponseWithheldError,
	reopenStagingDirectory,
	type StagedResponseInput,
	type StagingConfig,
	type SupportedEncoding,
	type WithheldInspectionSummary,
	type WithholdReason,
} from "./response-filter";
