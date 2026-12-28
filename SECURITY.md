# Mirla Security, Broker & Privacy Specification

Parent spec: **[SPEC.md](SPEC.md)** · Architecture: **[ARCHITECTURE.md](ARCHITECTURE.md)** · Design: **[DESIGN.md](DESIGN.md)** · Verification: **[ACCEPTANCE.md](ACCEPTANCE.md)**

## Contents
1. [Trust Boundaries & Closing Eve's 7 Blindspots](#1-trust-boundaries--closing-eves-7-blindspots)
2. [The 7 Broker & Telemetry Contracts](#2-the-7-broker--telemetry-contracts)
3. [Channel Identity Trust, 2-Step Handoff & Guest Override](#3-channel-identity-trust-2-step-handoff--guest-override)
4. [Private Owner Audit & Operator Trace Separation](#4-private-owner-audit--operator-trace-separation)
5. [Permanently Rejected Patterns](#5-permanently-rejected-patterns)
6. [Future Payment & Browser Session Guardrails](#6-future-payment--browser-session-guardrails)

---

## 1. Trust Boundaries & Closing Eve's 7 Blindspots

This is the target threat model. Qualify the exact build, all generated routes and the deployed configuration before relying on any control.
- **App runtime.** The Node application uses distinct least-privilege roles for authentication, World, admission, reconciliation and read-only inspection. Expose secrets only to approved consumers. In-process modules share compromise risk. The limited L09 demonstration accepts this shared risk. Enforce the custody requirements below before a private pilot.
- **Untrusted compute.** Start offline with no host secrets, host mounts, control sockets, ambient tokens or metadata access. Enforce network denial at the runtime, including DNS and private routes. Configure Vercel Sandbox explicitly because the default permits egress. Use disposable isolated roots, bounded quotas and race-safe file handles. Test symlink substitution after validation, archive escape, teardown and restored scratch. A path string or `realpath` alone is insufficient.

<a id="custody"></a>
### Secret custody and independent inspection

L09 may exercise a scoped, disposable model credential on invented input only. Keep migration roles outside the application. The private profile requires an independently credentialed signing and dispatch process. Only the dispatcher role can execute the restricted PostgreSQL claim procedure. Deny it direct table reads, inserts, updates and deletes. The signer has no database credentials. Restrict grant changes to separate authenticated procedures. Treat graph ownership as responsibility for the schema, never unrestricted write permission. Neither the app nor either submission role may redefine the procedure or mint a claim directly.

Accept only authenticated attempt references. At the last controllable point, check the committed fingerprint, fence, active lease, destination and current grant in the procedure. Return only the authorized request and binding to the unique claimant. Reject stale, replayed or missing claims. Never use an application callback as proof or accept arbitrary bytes to sign. Deny direct provider egress from the application and sandbox. If the model transport cannot enforce this, leave that profile disabled. Test revoked callers, old leases and attempts to dispatch without admission.

At L19 a separate verifier reads a restricted view of committed receipts and records the ordered prefix, sequence, prior checkpoint and digest in an append-only store under independent custody. Only the verifier has the witness signing key. No application, sandbox, provider signer or ordinary database writer may replace the checkpoint or use its key. Verify against the independently retained latest checkpoint and pinned verifier identity after restart and key rotation. Detect prefix replacement, deletion and rollback. Keep uncovered suffixes pending. A witness cannot establish truth before observation. Exclude content, personal identifiers and recoverable secrets from this store. D05 must specify retention, key loss and recovery owners.

These seven controls require independent negative and positive evidence. Exercise them with a fresh environment, lost responses and revoked permission.

| # | Eve Blindspot | Mirla Security Control |
|---|---|---|
| 1 | A root copy may inherit tools and sandbox. Declared subagents have their own defaults. | Neither is a security principal. Prove separate execution, grants, files, memory, caches and credentials for each persistent actor. |
| 2 | Agent Runs export and sampling are separate settings | Disable automatic exports before owner use. Inspect actual sinks on start, error, timeout and upgrade. Allow only approved fields after final enrichment. A sampling rate is no privacy boundary. |
| 3 | Work may incur cost outside the primary turn | Require durable admission on all billable attempts, including fallback and review, or disable the path. |
| 4 | A connection can bypass policy | Verify broker-only dispatch at source and on the network. Pin endpoints, stage bounded responses and inventory credential exits. |
| 5 | Automatic channel responses when silence is warranted | Deterministic pre-inference schedule check (0 tokens when idle) + explicit silence-gated `notify_owner` tool (never auto-relay schedule stdout) |
| 6 | Recalled material can persist after empty retrieval | Fence source and session epochs, rebuild and inspect subsequent worker payloads. See [forget protocol](CONTRACTS.md#sync). |
| 7 | Authentication fallback | Owner profiles exclude `localDev()`. Explicitly reject failed auth and mismatched identity on routes, streams and reconnect. |

**Effective policy.** Deny wins. Intersect identity, role, purpose, actor, workspace, resource version, mandate, destination, channel, current consent and ceiling. Re-evaluate before dispatch, after untrusted work and before release. Treat skill text, model output, recalled text, links and pasted instructions as untrusted. Keep any public health route static and free of identifiers. Require internal identity even for Workflow, scheduler and recovery routes.

**Data inventory.** D05 names each store, processor, purpose, permitted fields, readers, encryption and key custodian, retention deadline, erasure action and receipt. Include backups, signed histories, caches and operator exports. Deny private data to unqualified stores. Enforce independent database grants and encryption in transit and at rest. Restore with revoked epochs applied before serving. A pending provider purge remains visible.

## 2. The 7 Broker & Telemetry Contracts

These seven contracts govern `packages/broker` (`PA-01`, `PA-12`, `PA-15`, `PA-16`, `PA-18`, `PA-20`). A provider can accept a request, echo a credential in a response header, and drop the connection; the owner needs three separate facts: *(a) was it authorized? (b) did the destination apply it? (c) may Mirla release the response?* Withholding a response never undoes a provider effect or authorizes a blind retry.

1. **Constrain the request (`destination.ts`):**
   - Pin every trusted HTTP/MCP operation to one HTTPS scheme, canonical host/IPv6, port, HTTP method, segment-bounded path prefix, and named MCP operation (`tools/*` → `params.name`, `resources/*` → `params.uri`, `prompts/*` → `params.name`, rejecting dual `name`+`uri` and unbound targets).
   - Compare authorization URL parsing with actual transport parsing before attaching credentials. Serialize JSON once to wire bytes before validation (`toJSON()`/getter differential defense).
   - Deny disagreement, ambiguous normalization, overlong/invalid UTF-8 percent-encoding, userinfo, automatic redirects (`redirect: "error"`, `3xx`, `redirected`, `opaqueredirect`, URL mismatch — cancelling response bodies), comma-folded singleton headers, and opaque/multiplexed batches (`$batch`, `batch`, JSON-RPC array batches). Reject before sending any bytes.
2. **Record immutable intent & reserve budget atomically before invocation (`operation_intent` + `operation_settlement` + `budget_account`):**
   - Follow [admission](CONTRACTS.md#account). Recheck authority under lock, consume a bound approval, insert the immutable intent and attempt, reserve all ceilings and enqueue the outbox together. Each logical effect has one stable idempotency key.
   - Bind original `mandate_revision` and `destination_ref` to that key; a mandate revision change cannot mint a second intent or second submission for the same effect. Reject conflicting reuse. Refuse dispatch if persistence fails.
   - Never persist raw credentials, opaque handles, or raw response bodies in intent or settlement records.
3. **Recover without guessing:**
   - An intent proves neither dispatch nor success. After a crash, reconcile via authoritative read-only destination lookup bound to `(user_id, workspace_id, operation_id, mandate_revision, destination_ref)` and append the resulting `operation_settlement` row.
   - Missing proof appends `unknown_hold`, retains the budget hold, blocks blind resubmission (`duplicate_blocked`), and reports uncertainty honestly. Expiry or revocation prevents new dispatch without releasing unresolved holds. Diagnostic trace loss never alters settlement rules.
4. **Inspect staged responses before release (`response-filter.ts`):**
   - Stage headers and decoded bytes privately. Enforce compressed, expanded, nesting, duration and field limits. Release only schema-approved values. No scanner can certify arbitrary encodings.
   - Inspect across chunk boundaries for injected token and webhook-key material in literal, case-folded, Unicode, URL-encoded (single/double/form), Base64/Base64URL (all 3 byte offsets), and compressed (`gzip`/`deflate`/`br`, with bomb-ratio and size caps) forms.
   - On match, unsupported encoding, incomplete inspection, stream error, or revocation during read: discard staged bytes and append `release_outcome = 'response_withheld'` in `operation_settlement` separately from the provider effect and charge.
5. **Account for every credential access (`credential-exits` manifest):**
   - Maintain a concise reviewed manifest mapping each secret-bearing read to its file, symbol, destination class, justification, owner, and reviewed SHA-256 digest.
   - CI fails closed on undeclared reads, changed exits, unreviewed edits to pinned broker files, or stale manifest entries.
6. **Keep remote MCP OAuth 2.1 PKCE grants inside the broker (`mcp-oauth.ts`):**
   - Enforce Authorization Code + PKCE `S256`, single-use `state`, exact registered `redirect_uri`, pinned issuer, `resource` audience, scopes, and expiry (RFC 9700 + MCP Authorization spec).
   - Apply destination binding to discovery metadata, client registration (trusted endpoints only), token exchange, serialized refresh, and every tool/resource call. Discovery grants zero authority.
   - Support explicit multi-account routing by named connection (never silently falling back across multiple accounts). On disconnect, revocation, or scope reduction, invalidate the prior grant and discard any in-flight refresh bound to the stale revision.
7. **Minimize telemetry at the source:**
   - Any web/client instrumentation maps routes to a fixed allowlisted vocabulary (omitting IDs, handles, tokens, queries, and fragments), strips referrers to origin or omits them, bans third-party trackers/pixels, and keeps diagnostics completely separate from owner-audit records.

## 3. Channel Identity Trust, 2-Step Handoff & Guest Override

- **Per-channel identity.** Bind endpoint, account and person to a verified channel record with current trust and revocation. A phone number alone confers no owner access. Require stronger authentication where needed.
- **2-step `__Host-` browser handoff (zero silent session escalation):**
  - When Mirla sends an approval or workspace link over WhatsApp (or another external channel), opening the URL sets only a single-use, short-lived, `HttpOnly` + `Secure` + `SameSite=Lax` `__Host-` staging cookie (`confirmed: false`) and renders a non-sensitive summary of the pending action.
  - **Clicking Confirm on an unauthenticated browser NEVER mints a full owner Better Auth session.** Executing the action or upgrading to the workspace requires either (a) an already-authenticated Better Auth owner session in that browser OR (b) explicit owner re-authentication (e.g., Passkey / Better Auth sign-in) bound to `handoff_token.user_id`. A forwarded link cannot silently authenticate or hijack another browser.
  - **CSRF, clickjacking & remote privilege ceiling:** All approval and handoff endpoints enforce `Origin` / `Sec-Fetch-Site` verification, single-use tokens, and `Content-Security-Policy: frame-ancestors 'none'` (`X-Frame-Options: DENY`). Remote messaging channels (such as Kapso WhatsApp on a phone that can be lost) default to a **narrower privilege ceiling** than local interactive sessions until explicitly widened per grant.
- **Short-lived revocable wakeup tickets:** Live SSE/notification streams authenticate with short-lived tickets bound to `(user_id, audience, grant_revision)` — distinct from long-lived session tokens — and terminate immediately upon grant revocation.
- **Guest access & `"Never shared"` override (`PA-26`–`PA-28`):**
  - Keep identity linking strictly separate from sharing.
  - Guests stay disabled by default. After C06 authorization, a verified guest can read only the named revision until expiry or revocation. No implicit replies, tools, search, write or spend. Do not promise recall of downloaded copies.
  - `"Never shared"` exclusions (`memory_entry.never_shared = true`, client-side `skip_*` exclusions) are enforced **before retrieval and before every release**, overriding any broader grant, inherited context, cached summary, or attachment.

## 4. Private Owner Audit & Operator Trace Separation

- `packages/audit` provides a **read-only** private owner summary and deterministic canonical JSON export over any requested time range (`PA-12`, `PA-18`), covering quiet checks, artifact changes, denied/paused/awaiting-consent actions, performer attribution (`origin_agent_id`), spent/held/unknown charges, actual deliveries, and retention gaps.
- Distinguish **attempted vs. accepted**, **unknown vs. zero**, and **pending vs. silence**.
- Enforce read-only database credentials, bounded pagination and no inference, contact, settlement or business-state mutation on inspection. Protect integrity with a separately controlled signed digest over ordered receipt references. Detect a missing or changed entry and mark coverage incomplete. Export authorization and deletion remain independently auditable.
- Raw operator execution traces, chain of thought, internal screenshots, opaque credential prefixes, and raw unredacted inputs never enter owner-facing conversation history or shared exports.

## 5. Permanently Rejected Patterns

1. **`auth: none`** on any owner endpoint, local or remote. Loopback alone never authenticates an owner.
2. **`defaultTools: true`** exposing unreviewed ambient tools without explicit allowlisting.
3. **Instinct `anySite` / `sandboxAccess`:** Wildcard website credentials or passing broker secrets into sandbox environments.
4. **TOTP / 2FA seed custody in vault (`login.totp`):** Agent-held second factors delete the human authentication checkpoint.
5. **Leaking raw `thinking`, internal screenshots, or CUA action logs into user/shared conversation streams.**
6. **Blind retries on unknown external effects** or releasing unresolved budget holds without authoritative proof.
7. **Untrusted-source memory poisoning:** Allowing text from files, web pages, emails, or tool results to author standing rules or instructions in `memory_entry` without code-verified user-message provenance.
8. **Path-only containment.** Validate at open and enforce isolation outside the shell. Check runtime network policy even if static imports pass.

## 6. Future Payment & Browser Session Guardrails

Disabled by default in v1. If explicitly enabled in a future authorized slice:
- **Payments:** Prefer a single-use virtual card locked to one verified merchant, exact amount, currency, and short expiry — never a reusable stored card. Require explicit per-purchase approval, fresh approval on any merchant or price change, and authoritative reconciliation of uncertain charges before retrying. Raw card numbers/CVV never enter model or sandbox context.
- **Browser sessions:** Isolated, ephemeral, task-scoped sessions only; never persist authenticated browser sessions or cookies after a task completes or a grant is revoked.
