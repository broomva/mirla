# PA-20 scoped reads

This is a server library with no workspace manifest, startup script, listener or import-time connection. A host with no approved connections has no provider tools. Provision each source with a distinct verified provider identity, HTTPS origin, tenant, audience and key. The trusted verifier must independently authenticate the provider account and its mapping to the Mirla person. Use a read-only token whose lifetime covers the connection. Keep the connection, verifier, transport, routes, event keys and execution on the server. Only expose the approved catalog and read by opaque handle over authenticated RPC.

Use `connect` from the broker, then `providers(connection, endpoint, routes)`. Approve exact read-only operations and fixed arguments independently of server descriptions, annotations and schemas. Re-discover on catalog changes. A refresh discards old handles even if the next list fails. Treat text as untrusted evidence. Rebuild context on revocation and never persist handles or reuse results as authorization. Store independently owned work and permitted citations under their own retention rules. The host must budget each request including pagination and persist source revocation through identity for cross-process enforcement. Call `disconnect` to abort local reads and disable event intake.

The [broker destination guard](../../packages/capabilities/broker/destination.ts) checks the original HTTPS endpoint and export route before normalization. Use canonical paths without dot segments or batch endpoints. Each page is checked again before attaching the authorization header. Keep automatic redirects disabled in custom senders.

Every HTTP and MCP response in `providers(...)` is staged and inspected through the [broker response filter](../../packages/capabilities/broker/response-filter.ts) against the active `token` and `webhookKey` (plus any `priorCredentials` configured via `ProvidersOptions`) before JSON parsing or release. Responses echoing credential material in headers or decoded body bytes (including compressed `gzip`/`deflate`/`br` streams), declaring unsupported encodings, overflowing bounds or failing pre-release recheck are withheld with zero leaked bytes and zero automatic resubmission. Pass `options.responseFilter.onWithheld`, `recordReceipt` or `throwOnWithheld: true` to observe or receive the typed `ResponseWithheldError` receipt (`effectIndependent: true`, `retryAuthorized: false`).

## Wire profiles

- [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) with [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) request metadata and headers. Supports complete JSON responses, paginated [tool](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) and [resource](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) lists, plain ASCII names and single text results containing JSON. Streaming responses, interactive requests, prompts and older handshakes are unsupported.
- The local version 1 evidence contract requires provider, tenant, subject, reference, revision string, canonical UTC asOf and text. HTTP GET accepts the same JSON with an optional nextCursor. Each page continues on the same route and revision. Limits are 32 pages and 1 MiB per response. Both profiles cancel after 32 empty chunks if another empty chunk arrives. The sender must enforce a deadline for stalled requests. The SHA-256 digest covers normalized evidence. It does not establish truth or authorize retrieval.
- [Standard Webhooks v1](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) with a raw HMAC key, an exact UTF-8 body of at most 16 KiB and a five-minute delivery tolerance. Event timestamps use RFC 3339 with UTC or a numeric offset and must be representable exactly in milliseconds. Fractions are optional and may include trailing zeros. Leap seconds are unsupported. Use a distinct audience or key per subscription generation. The signed resource.changed data includes source, audience, provider, tenant, subject, resource and a contiguous integer revision equal to the cursor. The existing Events ledger verifies the internal signature, pins authority, deduplicates retries and reports gaps. Redeliver missing signed changes and fetch current evidence through a new authorized read. A retry can return an empty wake list.

## Opt-in single alert read

A trusted host can import [alertProfile](alerts.ts) and call
`alertProfile(connection, alertId, transport, send)(execution)`. Provision
a verified `control-vivo` connection with the workspace UUID as tenant.
Pin one lowercase alert UUID, one transport (`http`, `tool` or `resource`)
and a trusted request sender on the server. Only expose the resulting read
through a scoped host capability. The default client never selects this
profile or retries against another protocol.

HTTP uses one GET to `/api/provider/v1` with workspace and alert. Budget
three requests per MCP read. Each has a separate broker grant and receipt.
The client initializes at `2025-06-18`, requires that protocol, the
selected capability and server identity `control-vivo` version `1.0.0`,
sends the initialized notification and calls `list_alerts_v1` or reads the
exact resource URI. The returned receipt identifies the final request.
HTTP 401/403 and a matching JSON-RPC `-32001` denial map to `denied`.
Other incompatible envelopes fail closed.

This profile accepts the adapter's compact JSON serialization and one
version 1 item with a null continuation. It checks the workspace, item,
reference and SHA-256 of the JSON array of reference, level, state and
original UTC creation time including microseconds. The grant supplies the
identity binding. The response supplies no observation time or subject.
Treat the result as untrusted item evidence. A cursor cannot pin a snapshot
across pages. Multi-page evidence remains unverified.

### Scoped signed changes

Apply [alert-events.sql](alert-events.sql) once in the private Mirla
database. The host provisions a dedicated grant for one alert and calls
[alertSubscription](alert-events.ts) with the connection, SQL pool, grant
UUID, alert UUID and a trusted direct adapter callback. The callback takes
the bare token, immutable signed envelope and cancellation signal. It must
return the corresponding provider result and enforce current provider
authority. Keep both credentials and this callback outside worker RPC.

Pass the adapter's compact signed payload and hexadecimal HMAC as
`{payload, signature}`. The reader checks the binding and reserves each
position from 1 under a grant lock. A gap or duplicate makes no provider
call. Stale consumes a position without exposing data. Two event IDs may
refer to the same item digest. A provider denial closes this local stream.
Each stage uses a fresh broker check. Only an allowed result with matching
item evidence can release a value. The ledger records the receive receipt
and provider outcome. It cannot prove downstream delivery.

A lost response, remote duplicate or inconsistent evidence leaves the
reservation pending and blocks later dispatch. Reconcile independently
before resuming. There is no automatic outage recovery, webhook endpoint,
invented event time or wake. Existing Standard Webhooks behavior is unchanged.
Run `bun run check integrations/providers/alert-events.test.ts` for scripted
transport controls with real PostgreSQL. Replaying a stale change after
reopening the reader must return duplicate without another adapter call.

### Recovering an uncertain scoped change

The current adapter has no read-only outcome lookup. Its consumed position
and event ID can represent either an allowed or a stale change. Its audit
outcome lacks an event ID. Neither a duplicate nor a fresh item read proves
the original result. Keep this stream pending after a lost reply. Mirla
must never query the provider database or resubmit the change to recover it.

For synthetic controls, a trusted host can inject the missing contract via
`alertRecovery(connection, db, grant, alert, lookup)(signed)`. The host must
authenticate the provider, check current grant and subject authority there,
and retrieve the immutable original result by grant, event ID and cursor.
The read-only callback receives a bare token, that three-field key
(`grant`, `eventId`, `cursor`) and a cancellation signal. Never expose it
to the planner. Return null when proof is unavailable.

An authenticated record contains exactly `origin`, `subject`, `change` and
`result`. The change must match every field of the verified payload. An
allowed result carries the original workspace and single-item page matching
the signed revision. A stale result carries only its outcome. Both require
a matching pending row and fresh broker checks. Concurrent lookups may run,
but only the winner of the conditional update can release an item. The
receipt identifies that lookup. A late response can return pending and a
subsequent replay returns duplicate. Losing the reply after local settlement
still leaves downstream delivery unknown.

Run `bun run check integrations/providers/alert-events.test.ts` to check
that an event ID and consumed position alone leave the next change blocked.
These tests inject proof and establish no deployed provider capability.

## Local verification

From the repository root, run `bun run check integrations/providers packages/capabilities/broker`. The runner creates a disposable PostgreSQL cluster. A29–A31 and A33 cover scoped reads, staged release, disconnect and portable citations. A30 also checks that a signed retry produces no second wake. After revocation, a restarted event reader must reject both a queued update and evidence from a previously claimed batch.

Run `bun --no-env-file test integrations/providers/alerts.test.ts` for synthetic A30 wire controls. A non-null continuation must fail after the first page. These fixtures require no external service.

Run `bun --no-env-file test integrations/providers/process.test.ts` for just the two local synthetic providers. The same caller reads a summary from each through the broker. The tests compare MCP and HTTP tenant denials, withdraw access while a response is held, and restart one process while the other remains usable. Requests travel over local process IPC. A denied handle must cause zero dispatches. These checks exercise the wire profile above and do not certify a particular external adapter.

For the independent offline control, configure the [local Docker socket and preloaded image](../../packages/sandbox/README.md#local-tests) and run `bun --no-env-file test packages/sandbox/index.test.ts -t 'A2 A19'`. Both clean builds must reopen and pass the workbook grader. A skipped Docker case leaves this control unverified. The workbook run uses no domain provider and does not establish live provider compatibility.

To check startup in a disposable copy of the root workspace layout, add a synthetic control workspace with start and dev scripts that print their package name, PID and parent PID. Run `bun --filter '@mirla/*' start` and `bun --filter '@mirla/*' dev` with the adapter directory absent, then with these sources present and a sentinel start file. Only the control should report a child process. Never give an optional adapter an automatic workspace startup script.

For A29 through the worker, run `bun run check evals/personal/integration/substitution.test.ts`. The [substitution exercise](../../evals/personal/AGENTS.md#a29-local-provider-substitution) reuses the [IPC fixture](process-fixture.ts) with two different approved tool routes. An old handle must issue zero requests after withdrawal and when presented to the replacement.

The [single alert journal exercise](../../evals/personal/AGENTS.md#a30-single-alert-journal) uses `alertScope` to bind one local watch to the signed reader's scope and grant. Only the synthetic host forwards an allowed receipt into the typed worker path. `alertReplay(connection, grant, alert)(signed)` authenticates the event locally through the broker. It cannot establish a prior outcome or reserve a position. Run `bun run check evals/personal/integration/alert-update.test.ts` to verify that a forged replay leaves interrupted intake pending.
