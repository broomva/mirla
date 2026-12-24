# PA-01, PA-15 and PA-18 · scoped reads

Run the broker in a trusted server process. Supply the identity service and a receipt sink. Keep the execution on the authenticated server channel. Only trusted provisioning can call `issue` after approving the exact source, operation, destination and deadline (Unix milliseconds) for that execution. The broker rejects grants that would outlast the goal deadline. Use a nonsecret route identifier for the destination. Include the pinned version for a package.

Keep the admitted agent ID and revision on the host execution. Provision each source for exactly one agent and check the binding again before releasing cached bytes. A primary transfer conveys no credential.

Bind the approved route and credential inside the server adapter. Each invocation may perform one read or package fetch. Disable redirects and automatic retries. Each additional request requires another broker check. Combine goal cancellation and source disconnect signals with `AbortSignal.any` and pass the result when issuing. Adapters must honor abort. Persist authority changes through identity to invalidate executions across processes. Database changes alone are observed at the next check, including after an in-flight call.

Trusted callers may pass a dispatch ID and cancellation signal separately to `use`. The approved adapter receives a unique audit receipt ID, a combined abort signal and a stable operation ID. Deduplicate at the destination using that operation ID. Without a dispatch, the receipt ID identifies the operation. For a dispatch, cancellation, revocation or expiry before invocation returns a denied receipt so the caller can release the entire reservation. After invocation, revocation and expiry retain their distinct outcomes for reconciliation. After invocation, cancellation can leave the result uncertain. Cancelling one dispatch leaves the grant available for other calls.

Expose only the request fields over ephemeral worker RPC. Keep handles out of durable state, prompts and logs. Restart discards all grants. The broker discards adapter bodies and exceptions. It returns and records only a generated receipt ID, matched operation and outcome. An adapter may stage private data by receipt ID. A receipt grants no access. Any release of staged data requires independent authorization and integrity checks.

Run `bun test packages/capabilities/broker` with the disposable PostgreSQL socket described in the identity package. A8 and A20 evidence covers the broker boundary, including serialized receipt snapshots. Actual sandbox files, provider transports, package installation, artifact publication and durable audit storage are outside this slice.

## Durable intent and reconciliation

Use [createIntentBroker](intent.ts) with [createSqliteIntentStore](intent-store.ts) for PA-15/16 external mutations. Persist the scoped operation intent and budget hold in a single SQLite `BEGIN IMMEDIATE` transaction before invoking the adapter, and settle confirmed results and budget charges coherently in one transaction. Reconcile uncertain outcomes against an authoritative lookup proof before retrying; missing or forged proof keeps the hold open across restarts. Local tests exercise synthetic SQLite stores, child processes and fake destinations only.

## Destination checks

Use [guardDestination](destination.ts) before attaching credentials. Provision an HTTPS host, port, method and segment-bounded path prefix on the trusted server. For MCP, bind the RPC method and the approved tool name or resource URI. Compare the original URL with the transport interpretation before dispatch. Send only the verified request with automatic redirects disabled. A denied request returns a reason without a response body. A redirect response can follow one initial request and must never cause a second call.

The [provider reader](../../../integrations/providers/index.ts) binds each catalog read and export page inside the existing connection grant. The local tests use fake senders. They exercise request construction and response rejection. They do not establish network routing, real provider behavior or remote authorization.

## Response inspection and withholding

Use [createResponseFilter](response-filter.ts) or `inspectStagedResponse` (re-exported from [index.ts](index.ts)) inside trusted adapters before releasing any staged provider response headers or body bytes. Every response is buffered privately in bounded memory or `0o600` temp files inside a `0o700` staging directory, decoded only for `identity`, `gzip`, `deflate` and `br` within strict wire, decoded and decompression-ratio bounds, and scanned across arbitrary chunk boundaries for literal, case-folded (ASCII and context-free Unicode), URL-encoded and all three Base64/Base64URL byte-alignment forms of active and rotated credentials (`token` and `webhookKey`).

Before releasing even clean data, `recheckRelease` verifies current scope, grant and cancellation state, and staged bytes are integrity-checked by SHA-256 before any staging file is wiped and unlinked. Any match, unsupported encoding, decode failure, size or bomb overflow, abort, incomplete stream, failed recheck or integrity mismatch discards staged bytes and produces a typed `response_withheld` result (or `ResponseWithheldError` when raised by an adapter) with `effectIndependent: true` and `retryAuthorized: false`. Call `reopenStagingDirectory` on restart to wipe and remove orphaned `.stage` files without following symlinks. Withholding never undoes a provider effect or authorizes automatic resubmission.

## Remote MCP OAuth 2.1 PKCE custody

Use [createMcpOAuthCustody](mcp-oauth.ts) (re-exported from [index.ts](index.ts)) for PA-20 remote MCP OAuth 2.1 PKCE custody inside the trusted server boundary. Bind `S256` `code_verifier`, single-use `state`, exact registered `redirect_uri`, pinned HTTPS `issuer`, pinned RFC 8707 `resource` audience, approved `scopes`, caller `Execution`, and outer `grantExpiresAt` to one monotonic-revision grant record inside broker custody.

Discovery (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`) grants zero authority and validates metadata against pinned HTTPS endpoints. Dynamic client registration (RFC 7591) runs only against explicitly trusted issuers with a pinned registration endpoint; untrusted issuers, disabled registration, metadata mismatches and redirect escapes fail closed before sending any bytes. Every metadata, registration, token exchange, token refresh and MCP hop passes [guardDestination](destination.ts) plus exact pinned endpoint URL checks with redirects and batched/multiplexed calls disabled.

Concurrent token refreshes serialize per grant. On disconnect, revocation or scope reduction, the broker bumps and invalidates the prior grant revision, wipes held credentials and discards any in-flight refresh result bound to the old revision. Every MCP response is staged and inspected through [createResponseFilter](response-filter.ts) (including `gzip`/`deflate`/`br` decompression, header/body scanning across literal, case-folded, URL-encoded and all three Base64/Base64URL alignments, and post-`JSON.parse` decoded string scanning against active and rotated access/refresh tokens and client secrets) plus any optional custom `ResponseInspector` hook before release. Workers and narrower peers receive only opaque operation handles and sanitized results.

Local tests ([mcp-oauth-fixture.ts](mcp-oauth-fixture.ts), [mcp-oauth.test.ts](mcp-oauth.test.ts)) use deterministic local synthetic fake issuer and fake MCP server fixtures only. Live sign-in, external network transport and new scopes remain pending.
