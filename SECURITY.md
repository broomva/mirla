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

Mirla adopts Vercel Eve's dual-context security model (`eve@1.27.0` `security-model.md`):
- **Trusted App Runtime (Node `>=24`):** Holds `process.env`, Better Auth session verification, PostgreSQL transactions, and `packages/broker`. Tool implementations execute here and return only redacted, structured outcomes to the model.
- **Isolated Sandbox (`/workspace` on Vercel Sandbox microVM or Docker):** Executes untrusted shell commands (`bash`) and code with **zero `process.env`**, **zero credentials**, and **no path back into the app runtime**. Never use `host` sandbox or `just-bash` for untrusted execution.

Where Eve's defaults leave gaps, Mirla closes all **7 blindspots** explicitly:

| # | Eve Blindspot | Mirla Security Control |
|---|---|---|
| 1 | Built-in `subagents/` share parent tools & sandbox | Banned for security-isolated teammates (`PA-26`); persistent teammates get distinct principals, credentials, and sandboxes (Slice 4) |
| 2 | `Agent Runs` defaults to full trace sampling on deploy | Disable unfiltered trace sampling; keep redacted operator telemetry strictly separated from owner-audit exports and user conversation history |
| 3 | No hard pre-flight budget holds or unknown-charge locks | Ingress pause guard + AI SDK `LanguageModelMiddleware` + tool wrappers reserve PostgreSQL `budget_account` holds **before** inference/execution and retain unknown holds on crash/ambiguity |
| 4 | No destination/MCP pinning, response-echo withholding, or static exit manifest | Cherry-picked `destination.ts`, `response-filter.ts`, `mcp-oauth.ts` + CI `credential-exits` manifest (`packages/broker`) |
| 5 | Automatic channel responses when silence is warranted | Deterministic pre-inference schedule check (0 tokens when idle) + explicit silence-gated `notify_owner` tool (never auto-relay schedule stdout) |
| 6 | Compaction & active turn buffers retain forgotten/revoked facts | Ephemeral per-turn `defineMemoryProvider.recall()` injection + synchronous Eve session-checkpoint rotation/filtering from PG `interaction_event` on `forget` or grant revocation |
| 7 | `auth: none` / permissive dev defaults risking public exposure | `eveChannel({ auth: [betterAuthSession(), localDev()] })` fails closed (`401`); `localDev()` gated on `NODE_ENV=development && MIRLA_LOCAL_DEV=1` + loopback + zero `X-Forwarded-*`; CI rejects `auth: none` |

## 2. The 7 Broker & Telemetry Contracts

These seven contracts govern `packages/broker` (`PA-01`, `PA-12`, `PA-15`, `PA-16`, `PA-18`, `PA-20`). A provider can accept a request, echo a credential in a response header, and drop the connection; the owner needs three separate facts: *(a) was it authorized? (b) did the destination apply it? (c) may Mirla release the response?* Withholding a response never undoes a provider effect or authorizes a blind retry.

1. **Constrain the request (`destination.ts`):**
   - Pin every trusted HTTP/MCP operation to one HTTPS scheme, canonical host/IPv6, port, HTTP method, segment-bounded path prefix, and named MCP operation (`tools/*` → `params.name`, `resources/*` → `params.uri`, `prompts/*` → `params.name`, rejecting dual `name`+`uri` and unbound targets).
   - Compare authorization URL parsing with actual transport parsing before attaching credentials. Serialize JSON once to wire bytes before validation (`toJSON()`/getter differential defense).
   - Deny disagreement, ambiguous normalization, overlong/invalid UTF-8 percent-encoding, userinfo, automatic redirects (`redirect: "error"`, `3xx`, `redirected`, `opaqueredirect`, URL mismatch — cancelling response bodies), comma-folded singleton headers, and opaque/multiplexed batches (`$batch`, `batch`, JSON-RPC array batches). Reject before sending any bytes.
2. **Record immutable intent & reserve budget atomically before invocation (`operation_intent` + `operation_settlement` + `budget_account`):**
   - Inside one PostgreSQL transaction, recheck current authority/grant revision, reserve maximum authorized cost against person & workspace ceilings, insert an immutable `operation_intent` keyed by `UNIQUE (user_id, workspace_id, operation_id)`, and append an initial `operation_settlement` (`status = 'reserved'`).
   - Bind original `mandate_revision` and `destination_ref` to that key; a mandate revision change cannot mint a second intent or second submission for the same effect. Reject conflicting reuse. Refuse dispatch if persistence fails.
   - Never persist raw credentials, opaque handles, or raw response bodies in intent or settlement records.
3. **Recover without guessing:**
   - An intent proves neither dispatch nor success. After a crash, reconcile via authoritative read-only destination lookup bound to `(user_id, workspace_id, operation_id, mandate_revision, destination_ref)` and append the resulting `operation_settlement` row.
   - Missing proof appends `unknown_hold`, retains the budget hold, blocks blind resubmission (`duplicate_blocked`), and reports uncertainty honestly. Expiry or revocation prevents new dispatch without releasing unresolved holds. Diagnostic trace loss never alters settlement rules.
4. **Inspect staged responses before release (`response-filter.ts`):**
   - Stage response headers and bounded decoded bytes privately before releasing a single byte to the model or sandbox (no partial streaming before inspection completes).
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

- **Per-channel identity trust ledger (`channel_identity`):** Every messaging endpoint (HTTP session, Kapso WhatsApp phone/JID, future mobile device) tracks `first_seen_at`, `last_seen_at`, `trust_level`, confirmation lock, and revocation timestamp. Unverified or newly seen endpoints receive zero access to private memory, workspace files, or execution tools (`A1`).
- **2-step `__Host-` browser handoff (zero silent session escalation):**
  - When Mirla sends an approval or workspace link over WhatsApp (or another external channel), opening the URL sets only a single-use, short-lived, `HttpOnly` + `Secure` + `SameSite=Lax` `__Host-` staging cookie (`confirmed: false`) and renders a non-sensitive summary of the pending action.
  - **Clicking Confirm on an unauthenticated browser NEVER mints a full owner Better Auth session.** Executing the action or upgrading to the workspace requires either (a) an already-authenticated Better Auth owner session in that browser OR (b) explicit owner re-authentication (e.g., Passkey / Better Auth sign-in) bound to `handoff_token.user_id`. A forwarded link cannot silently authenticate or hijack another browser.
  - **CSRF, clickjacking & remote privilege ceiling:** All approval and handoff endpoints enforce `Origin` / `Sec-Fetch-Site` verification, single-use tokens, and `Content-Security-Policy: frame-ancestors 'none'` (`X-Frame-Options: DENY`). Remote messaging channels (such as Kapso WhatsApp on a phone that can be lost) default to a **narrower privilege ceiling** than local interactive sessions until explicitly widened per grant.
- **Short-lived revocable wakeup tickets:** Live SSE/notification streams authenticate with short-lived tickets bound to `(user_id, audience, grant_revision)` — distinct from long-lived session tokens — and terminate immediately upon grant revocation.
- **Guest access & `"Never shared"` override (`PA-26`–`PA-28`):**
  - Keep identity linking strictly separate from sharing.
  - A verified guest may read only explicitly shared artifact revisions and reply inside the authorized conversation — with **zero** write, spending, delegation, external messaging, or private search tools exposed.
  - `"Never shared"` exclusions (`memory_entry.never_shared = true`, client-side `skip_*` exclusions) are enforced **before retrieval and before every release**, overriding any broader grant, inherited context, cached summary, or attachment.

## 4. Private Owner Audit & Operator Trace Separation

- `packages/audit` provides a **read-only** private owner summary and deterministic canonical JSON export over any requested time range (`PA-12`, `PA-18`), covering quiet checks, artifact changes, denied/paused/awaiting-consent actions, performer attribution (`origin_agent_id`), spent/held/unknown charges, actual deliveries, and retention gaps.
- Distinguish **attempted vs. accepted**, **unknown vs. zero**, and **pending vs. silence**.
- Reading or exporting an audit causes **zero inference, zero delivery, and zero state mutation**.
- Raw operator execution traces, chain of thought, internal screenshots, opaque credential prefixes, and raw unredacted inputs never enter owner-facing conversation history or shared exports.

## 5. Permanently Rejected Patterns

1. **`auth: none`** on any non-local HTTP or channel endpoint.
2. **`defaultTools: true`** exposing unreviewed ambient tools without explicit allowlisting.
3. **Instinct `anySite` / `sandboxAccess`:** Wildcard website credentials or passing broker secrets into sandbox environments.
4. **TOTP / 2FA seed custody in vault (`login.totp`):** Agent-held second factors delete the human authentication checkpoint.
5. **Leaking raw `thinking`, internal screenshots, or CUA action logs into user/shared conversation streams.**
6. **Blind retries on unknown external effects** or releasing unresolved budget holds without authoritative proof.
7. **Untrusted-source memory poisoning:** Allowing text from files, web pages, emails, or tool results to author standing rules or instructions in `memory_entry` without code-verified user-message provenance.
8. **Prefix-only workspace path checks:** Authorizing file writes by string prefix rather than canonical `realpath` segment comparison just before open/write.

## 6. Future Payment & Browser Session Guardrails

Disabled by default in v1. If explicitly enabled in a future authorized slice:
- **Payments:** Prefer a single-use virtual card locked to one verified merchant, exact amount, currency, and short expiry — never a reusable stored card. Require explicit per-purchase approval, fresh approval on any merchant or price change, and authoritative reconciliation of uncertain charges before retrying. Raw card numbers/CVV never enter model or sandbox context.
- **Browser sessions:** Isolated, ephemeral, task-scoped sessions only; never persist authenticated browser sessions or cookies after a task completes or a grant is revoked.
