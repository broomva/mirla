# Mirla Architecture Specification

Parent spec: **[SPEC.md](SPEC.md)** · Security: **[SECURITY.md](SECURITY.md)** · Design: **[DESIGN.md](DESIGN.md)** · Verification: **[ACCEPTANCE.md](ACCEPTANCE.md)**

## Contents
1. [Monorepo & Toolchain](#1-monorepo--toolchain)
2. [Vercel Eve `1.27+` Authoring Architecture](#2-vercel-eve-127-authoring-architecture)
3. [Dedicated Single-User Deployment Topology](#3-dedicated-single-user-deployment-topology)
4. [PostgreSQL, Drizzle & Better Auth Data Contracts](#4-postgresql-drizzle--better-auth-data-contracts)
5. [Pre-Flight Budget Interception & Zero-Token Scheduling](#5-pre-flight-budget-interception--zero-token-scheduling)
6. [Memory, Turn-Buffer Scrubbing, Dreaming & Skill Evolution](#6-memory-turn-buffer-scrubbing-dreaming--skill-evolution)
7. [Steering, Coalescing, Adaptive Effort & Cross-Device Continuity](#7-steering-coalescing-adaptive-effort--cross-device-continuity)
8. [Kapso WhatsApp Channel Contract (Slice 3)](#8-kapso-whatsapp-channel-contract-slice-3)
9. [Persistent Agent Teams & Shared Project Context (Slice 4)](#9-persistent-agent-teams--shared-project-context-slice-4)

---

## 1. Monorepo & Toolchain

Mirla uses a **Turborepo** monorepo following Vercel best practices:
- **Runtime:** Node.js `>=24` (`"engines": { "node": ">=24" }`) executes `eve@1.27+`, `packages/*`, and tests natively. Never pass `--bun` to `eve` (Eve explicitly rejects Bun as its runtime). Never import `Bun.sql` or `bun:sqlite` in runtime code.
- **Package manager & static tooling:** Bun (`bun install --frozen-lockfile`, `bun.lock`) for fast workspace installs; **Biome** for formatting and linting; **TypeScript** strict mode (`tsc --noEmit`); **Turborepo** (`turbo.json`) orchestrating `lint`, `typecheck`, `build`, `test`, and `dev`.

```text
mirla/
├── turbo.json                  # Remote/local cached pipelines: lint, typecheck, build, test, dev
├── package.json                # Workspaces: ["apps/*", "packages/*"], engines.node >= 24
├── biome.json                  # Shared formatting & lint rules
├── SPEC.md                     # Canonical product specification & index
├── ARCHITECTURE.md             # System & runtime specification (this file)
├── SECURITY.md                 # Trust boundaries, credential broker & audit
├── DESIGN.md                   # Product experience, visual identity & living world
├── ACCEPTANCE.md               # Release gates, A1–A48, C1–C3, W1–W13, SC6 & rails
├── mirla.arch.yaml             # Executable 6-tier Tekton architecture model + fitness rules
├── apps/
│   └── agent/                  # Canonical Vercel Eve app (Node >=24, eve@1.27+)
│       ├── package.json        # Pinned exact eve version (e.g. "eve": "1.27.0")
│       ├── tsconfig.json
│       └── agent/
│           ├── agent.ts        # defineAgent({ model: withBudgetGuard(model), defaultTools: false, ... })
│           ├── instructions.md # General first-principles contract, silence & consent rules
│           ├── tools/          # Explicitly allowlisted Eve sandbox tools + grouped Mirla tools
│           ├── skills/         # On-demand markdown skills (general, user-extensible)
│           ├── hooks/          # Audit, presence, consent/draft & post-turn reconciliation hooks
│           ├── channels/       # eve.ts (Better Auth ordered walk); Slice 3: whatsapp.ts (Kapso)
│           ├── connections/    # Slice 2: Broker-mediated external MCP/HTTP connections
│           ├── memory/         # PostgreSQL defineMemoryProvider (recall, capture, forget + scrub)
│           ├── schedules/      # Slice 2: Deterministic PG pre-check + silence-gated wakes
│           ├── sandbox/        # Isolated per-session sandbox (Vercel Sandbox / Docker)
│           └── instrumentation/# Minimized, redacted telemetry (strictly separate from chat)
└── packages/
    ├── db/                     # PostgreSQL schema & migrations (Drizzle ORM + postgres.js, Node >=24)
    ├── auth/                   # Better Auth (drizzleAdapter) + Eve AuthFn + 2-step __Host- handoff
    ├── broker/                 # Pre-flight budget middleware, atomic PG intent/settlement, destination, response-filter, mcp-oauth
    ├── memory/                 # Scoped recall/capture/correction/erasure, turn-buffer rotation & dreaming
    └── audit/                  # Read-only private owner-audit export & PA-31 presence projection
```

## 2. Vercel Eve `1.27+` Authoring Architecture

Mirla uses Eve's standard filesystem conventions and primitives natively (verified against `eve@1.27.0` bundled docs):

| Eve Primitive | Mirla Usage | Why Native Eve |
|---|---|---|
| `defineAgent` (`agent/agent.ts`) | Pins AI Gateway model + fallback wrapped in Mirla's pre-flight budget `LanguageModelMiddleware`, sets `defaultTools: false`, binds custom tools, hooks, memory provider, and sandbox | Eliminates custom model/turn/compaction loop (`PA-13`) while enforcing hard pre-flight budget caps (`PA-11`) |
| Built-in Sandbox (`agent/sandbox/`) | Uses `Vercel Sandbox` (production microVM) or Docker (local) — never `host` for untrusted code; `process.env` never enters `/workspace` | Hardware/container isolation with zero secret leakage (`PA-04`, `PA-15`) |
| Allowlisted Tools (`agent/tools/`) | Explicitly opts in Eve's sandbox tools (`bash`, `read_file`, `write_file`, `edit_file`, `glob`, `grep`) wrapped with pre-flight budget/approval guards + grouped self-describing Mirla tools (Kapso `action`-dispatch pattern) | General computer capability without bloating tool budget or exposing ambient secrets |
| Background Tasks | Leverages Eve's automatic `>120s` bash promotion + `eve__task_cancel` + `<task_result>` delivery | Long-running scripts stay non-blocking while chat remains responsive (`PA-16`) |
| HITL (`eve/tools/approval`) | Uses `always()`, `once()`, `auto({ model: withBudgetGuard("typesafe-ai/jev") })`, and `steered()` on side-effecting tools; turns pause at zero compute and survive restarts | Durable approval & question waits without custom polling (`PA-02`, `PA-08`) |
| `defineState` | Stores minimal turn/session pointers; canonical durable business state lives in PostgreSQL (`packages/db`) so state survives model/provider switches (`PA-19`) | Survives restarts without locking Mirla to opaque provider tokens |
| `defineMemoryProvider` (`agent/memory/`) | Implements ephemeral `recall` (`turn.started`), `capture` (`turn.completed`), and `forget` tool (with session-checkpoint rotation) backed by `packages/memory` + PostgreSQL | Enforces provenance, direct-correction precedence, and instant turn-buffer + cache erasure (`PA-06`, `PA-14`) |
| `defineHook` (`agent/hooks/`) | Observes `session.started`, `turn.settled`, `call.settled`, `content.completed`; reconciles actual usage against pre-flight holds and emits grounded `PA-31` presence, consent/draft & audit events via `ctx.emitData` | Single verified event stream feeding status, audit, and future UI (`PA-12`, `PA-31`) |
| `eveChannel({ auth: [...] })` | Ordered auth walk `[betterAuthSession(), localDev()]`, fail-closed `401`, immutable session IDs, cursor reconnect | Unified authenticated transport across `eve dev` TUI, HTTP, Web Chat, and ACP (`PA-01`, `PA-18`) |
| `@eve/self-improvement` | Minimized opt-in telemetry + reproducible skill/harness PR proposals with `no-findings` silence discipline | Grounded improvement without unreviewed self-modification (`PA-07`) |

- **`localDev()` production exclusion guard:** `localDev()` in `eveChannel({ auth: [betterAuthSession(), localDev()] })` is active **only** when `NODE_ENV === "development"` AND `MIRLA_LOCAL_DEV === "1"` AND the peer socket is loopback (`127.0.0.1` / `::1`) AND no proxy headers (`X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded`) are present. Setting `MIRLA_LOCAL_DEV=1` when `NODE_ENV === "production"` fails closed at process startup.

## 3. Dedicated Single-User Deployment Topology

Before exploring multi-tenancy, Mirla targets **one dedicated single-process Node `>=24` Eve deployment + one dedicated PostgreSQL database + one isolated sandbox boundary per user**:
- **Single-process Node `>=24` app runtime:** Runs `apps/agent` importing `packages/{db,auth,broker,memory,audit}` in-process (zero second runtime or RPC shim). Untrusted shell/code execution always runs out-of-process in Eve's isolated sandbox (`/workspace`, no `process.env`).
- **Two-way door to multi-process / multi-tenant:** Every external broker call goes through `packages/broker`'s typed interface, so lifting `packages/broker` into a separate process or adding tenant partitioning later requires changing only the adapter boundary.
- **Deployment evaluation (Slice 1):** Benchmark **Vercel** (`eve deploy`, Vercel Sandbox, Workflow SDK, AI Gateway + Neon Postgres) vs. **Railway** (Node `>=24` service + Docker sandbox + Railway Postgres) on cold-start latency, sandbox reliability, Workflow SDK durability, and per-user monthly cost.

## 4. PostgreSQL, Drizzle & Better Auth Data Contracts

All durable Mirla state lives in PostgreSQL (`packages/db`, **Drizzle ORM + `postgres.js`** — locked to align with Better Auth's native `drizzleAdapter`) and is independent of any LLM provider's opaque continuation token (`PA-19`).

### Core Tables (Slice 1 Foundation, Schema-Ready for Slices 2–4)
- **Identity & Auth (`packages/auth`):** Better Auth core tables (`user`, `session`, `account`, `verification`), plus Mirla extensions:
  - `channel_identity`: `(id, user_id, channel, external_endpoint, trust_level, first_seen_at, last_seen_at, confirmed_at, locked, revoked_at)` — per-channel identity trust ledger.
  - `handoff_token`: `(id, user_id, scope, action_ref, target_url, revision, confirmed, expires_at, consumed_at)` — 2-step `__Host-` browser handoff state (see [SECURITY.md](SECURITY.md) §3).
  - `authority_grant`: `(id, user_id, agent_id, scope, capability, destination_class, revision, ceiling_usd, expires_at, revoked_at)` — narrower per-goal/connector grants with monotonic revision numbers.
- **Workspace & Artifacts (`PA-03`, `PA-05`):**
  - `workspace_artifact` & `artifact_revision`: stable artifact ID, immutable content-addressed revisions, provenance (generating code, input revisions, runtime manifest), owner, explicit share grants (`share_grant` naming exact revision + audience; new revisions stay private).
- **Atomic Intent, Settlement & Budget Ledger (`packages/broker`, `PA-11`, `PA-15`, `PA-16`):**
  - `budget_account`: person & workspace ceilings, `unattended_24h_run_cap`, `unattended_24h_spend_cap_usd`, spent, held, unknown-hold totals, pause flag (checked without inference for `A26`).
  - `operation_intent` *(strictly immutable, append-only)*: `(id, user_id, workspace_id, agent_id, turn_id, operation_id, run_mode [interactive|unattended], mandate_revision, grant_revision, destination_ref, max_cost_usd, created_at)` — `UNIQUE (user_id, workspace_id, operation_id)` preventing conflicting reuse or duplicate submission across crashes and mandate revisions.
  - `operation_settlement` *(append-only outcome log)*: `(id, intent_id, seq, status [reserved|settled|unknown_hold|duplicate_blocked|cancelled], actual_cost_usd, provider_outcome, release_outcome [released|response_withheld|none], created_at, reconciled_at)` with monotonic `seq`/`created_at` ordering and a partial unique index `UNIQUE (intent_id) WHERE status IN ('settled', 'cancelled')` so concurrent crash reconcilers can never double-adjust `budget_account`.
- **Interaction, Consent, Drafts & Presence (`PA-12`, `PA-16`, `PA-18`, `PA-31`):**
  - `interaction_event`: append-only event log with monotonic sequence cursor + `updated_at` change cursor (dual-cursor pattern), carrying `origin_agent_id`, `audience`, referenced and captured `memory_ids` / `grant_ids` (for deterministic session-checkpoint filtering on `forget`/revocation; `capture()` back-tags the originating user `interaction_event`), typed consent requests (`interaction_id`, `target_version`, `grant_revision`, single-use consumption), and inline editable drafts (`draft_id`, `label`, `before_content`, `proposed_content`, `user_value`, `user_edited_at`, `device_id`, `base_revision`).
  - `presence_state`: materialized single source of truth per goal/agent (`idle`, `running`, `awaiting_consent`, `paused`, `uncertain`, `completed`) updated only by verified Eve hook events.
- **Memory, Dreaming & Skills (`packages/memory`, `PA-06`, `PA-07`, `PA-32`):**
  - `memory_entry`: `(id, user_id, agent_id, kind [fact|preference|correction|decision|unfinished], content, source_ref, source_user_event_id, source_span, confidence, never_shared, supersedes_id, erased_at)` — standing rules/preferences require `source_user_event_id` + verbatim `source_span` verified in code against a user-authored `interaction_event`.
  - `decision_record`: `(id, user_id, session_id, decision, reason, rejected_alternatives, observed_evidence, source_event_ids, created_at, erased_at)` — structured compaction records extracted before summarization (subject to `forget` and grant-revocation erasure).
  - `dream_proposal`: `(id, user_id, category, evidence_refs, counterexamples, confidence, status [proposed|accepted|dismissed|undone], undo_payload, expires_at)`.
  - `skill_version`: `(id, owner_id, slug, version, shared_scope, manifest, test_receipt, pinned_by_user, rolled_back_at)`.
- **Mandates, Events & Schedules (`PA-08`–`PA-10`, `PA-17`, `PA-21`):**
  - `mandate` & `schedule_watch`: standing goals, timezone, quiet hours, next eligible condition, stop condition, silence backoff state, topic-decline flags.
  - `domain_event`: `(source, event_id)` deduplicated intake ledger, sync epoch (`409` epoch fencing), self-effect tag (preventing recursive self-wakes).

## 5. Pre-Flight Budget Interception & Zero-Token Scheduling

Post-hoc hooks (`turn.settled`, `call.settled`) only reconcile **actual** spend; they cannot prevent overspend or enforce zero-inference pause (`PA-11`, `A7`, `A26`). Mirla enforces blocking pre-flight interception at **three points**:

1. **Channel & schedule ingress guard (zero-inference pause):** Before entering Eve's turn loop, `eveChannel()` auth/ingress and `agent/schedules/` query `budget_account.paused` and available balance in PostgreSQL. If paused or exhausted, autonomous work refuses with **0 model tokens** and interactive control actions (inspect usage, cancel goal, revoke connector, unpause) execute directly via deterministic HTTP/tool endpoints without calling any model (`A26`).
2. **Model-layer `LanguageModelMiddleware` (`packages/broker/budget-middleware.ts`):** Wraps **every** AI SDK model instance — primary `defineAgent({ model })`, fallback models, compaction models, dreaming models, and secondary HITL models (`auto({ model: withBudgetGuard("typesafe-ai/jev") })`). Per-turn identity and budget scope `(user_id, workspace_id, agent_id, turn_id, run_mode, mandate_revision, grant_revision)` propagate into the middleware through fail-closed `AsyncLocalStorage` (missing context aborts before any upstream call). For **every** LLM invocation (primary step, retry, compaction, dreaming, or secondary HITL call), the middleware derives a distinct deterministic per-invocation `operation_id` (e.g., `${turn_id}:llm:${invocation_seq}`) so multi-step turns never collide on `UNIQUE (user_id, workspace_id, operation_id)`, opens a PostgreSQL transaction to check `budget_account.paused`, enforces the **rolling 24-hour sliding window** on `run_mode = 'unattended'` run count (`unattended_24h_run_cap`) and spend (`unattended_24h_spend_cap_usd`, eliminating 2× midnight-reset bursts), and reserves a conservative max-token ceiling (`operation_intent` + `budget_account.held += reserve`). On stream completion, `operation_settlement` replaces the hold with actual token cost; on crash/abort, the hold stays locked until reconciled.
3. **Pre-execution tool, sandbox & path-confinement wrapper (`agent/tools/`):** Every allowlisted sandbox or brokered tool reserves its compute/external cost ceiling in PostgreSQL *before* executing, enforces canonical `realpath` segment-by-segment confinement inside `/workspace` just before read/write (blocking `..`, symlink traversal, and case-folding escapes, while container/mount isolation and `stat.nlink` checks prevent cross-boundary hardlinks), computes **harness-grounded evidence** (files opened, line ranges, tool errors) outside the model, and settles on return. For background tasks and Slice 4 workers, if required inputs were never read by the harness, the report is automatically flagged `incomplete` regardless of model claims (*"Claims come from the model. Evidence comes from the harness."*).

### Zero-Token Pre-Inference Scheduling & Silence Suppression (`PA-10`, `PA-17`, `A10`)
- Each entry in `agent/schedules/` runs a **deterministic TypeScript + PostgreSQL pre-check** *before* invoking `defineAgent()`: it evaluates `budget_account.paused`, event dedup `(source, event_id)`, per-resource coalescing, self-effect tags, quiet hours, topic-decline flags, and material-change content hashes. When nothing eligible changed, the handler exits immediately with **0 model tokens, 0 sandbox boots, and 0 outbound messages**.
- **Positive-evidence deadlines & external dead-man's switch:** Scheduled watches evaluate to three explicit states — `satisfied`, `pending` (until deadline + grace), or `failed` (missing positive evidence after deadline + grace, never mistaking an unexecuted job for "no errors"). Each dedicated deployment emits a periodic external heartbeat (e.g., Healthchecks-style dead-man's switch) so a stopped runtime or host failure alerts the owner independently.
- When an autonomous wake *does* invoke `defineAgent()`, schedule stdout is **never** auto-sent to any user channel. Outbound user contact happens **only** when the model explicitly calls Mirla's silence-gated `notify_owner` tool (which enforces quiet hours, batching, backoff, and revocation before delivery).
- **4-layer fault evidence:** Every run records structured evidence at all four layers — *(1) runtime start/heartbeat, (2) pre-call assembled context hash/refs, (3) raw model proposal, and (4) post-call syntax/authority/semantic validation & commit* — so any failure assigns cleanly to one layer without guessing.

## 6. Memory, Turn-Buffer Scrubbing, Dreaming & Skill Evolution

- **Separation of memory tiers (`PA-06`, `PA-14`):** Working context (Eve turn buffer) stays distinct from private long-term memory (`memory_entry`), shared project records (`SC1`), and unfinished mandates.
- **Direct correction, instant `forget` & active Eve turn-buffer scrubbing (Blindspot #6, `A16`, `A37`):**
  - Direct user corrections (`kind = 'correction'`) and inline draft edits (`user_value !== proposed_content`) override inferred habits.
  - Recalled `memory_entry` items and retrieved external excerpts are injected by `defineMemoryProvider.recall()` purely as **ephemeral per-turn system context** — never persisted into raw turn history.
  - **Deterministic memory-poisoning guard:** `packages/memory` verifies in code that any standing rule, instruction, or durable preference written to `memory_entry` cites a verbatim span present in a **user-authored** `interaction_event` (`source_user_event_id`, `source_span`). Text from files, web pages, emails, or tool results may inform a turn's answer but can **never** create a standing rule.
  - Calling `defineMemoryProvider.capture()` back-tags the originating user `interaction_event` with the newly created `memory_id`. Calling `forget` or revoking a grant sets `erased_at` / `revoked_at`, purges dependent `decision_record` rows (matching excised `source_event_ids`), summaries, dream proposals, and warm caches immediately, **AND synchronously rotates/re-materializes the active Eve session checkpoint** from filtered PostgreSQL `interaction_event` rows (excising both originating capture turns and downstream turns/tool outputs tagged with the erased `memory_ids` or revoked `grant_ids`) before the next model call starts — ensuring forgotten facts cannot survive in Eve's active turn buffer or compacted summary.
- **Compaction with structured reasons (`PA-14`, `A15`):** Before Eve compacts, Mirla extracts structured `decision_record` entries (`decision`, `reason`, `rejected_alternatives`, `observed_evidence`, `source_event_ids`) into PostgreSQL so rejected options are never retried later. Summaries keep pointers to source `interaction_event` rows and are **always rebuilt from original events — never summarized from a prior summary** (preventing compounding drift). On compaction or model-window switch, `recall` re-injects active mandate constraints, latest corrections, pending approvals, and exact artifact revisions.
- **Dreaming & Skill Evolution (`PA-07`, `PA-32`, Slice 2):**
  - Reflection/dreaming runs only within explicit budget and permission triggered by authorized work or new evidence — **never** on idle time alone.
  - Candidate skills record provenance, intended scope, permissions, examples, counterexamples, and held-out tests. Promotion requires passing held-out checks; rollback restores the pinned prior version.
  - **Hard authority boundary:** The agent may evolve notes, scripts, retrieval preferences, and private skills; **authority stays outside the agent** (identity, policy, spending limits, credential access, isolation, retention, mandatory gates, external recipients, and shared-skill approval).

## 7. Steering, Coalescing, Adaptive Effort & Cross-Device Continuity

- **Live steering priority (`PA-16`):** Direct user messages preempt queued background wakes, bump the mandate revision, cancel obsolete descendants, and fence stale in-flight results at commit so superseded outputs never publish (`A13`, `A21`, `A22`).
- **Event coalescing (`PA-17`, `A23`):** Deduplicate events by `(source, event_id)`, coalesce bursts per `(mandate, resource)` without dropping distinct obligations or deadlines, and tag Mirla's own writes so saving an artifact never recursively wakes its own watch.
- **Adaptive effort (`PA-22`, `A32`, Slice 2):** Simple queries answer directly with zero unnecessary tool calls (`A13`); hard tasks may request higher model reasoning tiers or background sandbox compute within shared PostgreSQL budget ceilings.
- **Conversation continuity across devices & channels (`PA-18`, Slice 3+):**
  - Record request, wake, and delivery outcome separately; a queued reply never proves delivery.
  - Live wakeup streams use short-lived tickets bound to `(user_id, audience, grant_revision)` purely as invalidation hints; revocation immediately terminates the stream, and reconnects replay both `after` (append) and `since` (edits/deletes) cursors through an authorized snapshot boundary (`C2`).
  - Unsent draft edits stay private across reconnects; if two devices edit the same draft, preserve both authorized versions and require fresh consent before sending (`C1`).
  - **Client-side `skip_*` exclusion sync (Slice 3+, `C3`):** Foreground and chunked history sync endpoints bind to a single sync epoch (`409 Conflict` returns `{ epoch, skip_* }` so `"Never shared"` sources are filtered **before** leaving the device, and re-enforced on receipt).

## 8. Kapso WhatsApp Channel Contract (Slice 3)

- Implemented as a standard Eve channel adapter at `apps/agent/agent/channels/whatsapp.ts` backed by **`@kapso/whatsapp-cloud-api`** (zero changes to `agent/agent.ts` capabilities, permissions, or memory).
- **Ingress security:** Constant-time HMAC webhook signature verification, `(source, message_id)` replay deduplication, and `channel_identity` lookup/trust verification before waking a turn.
- **Onboarding:** Uses Kapso Setup Links for WABA onboarding so users connect WhatsApp without pasting raw Meta tokens into prompts or chat.
- **Tool ergonomics:** External/channel tool surfaces follow Kapso's grouped self-describing `action` schema pattern to keep the model's tool list compact and predictable.
- **Approval & workspace links over WhatsApp:** Any link sent to WhatsApp pointing to a web approval or artifact view uses the 2-step `__Host-` handoff contract ([SECURITY.md](SECURITY.md) §3).

## 9. Persistent Agent Teams & Shared Project Context (Slice 4)

Deferred until Slice 1–3 single-agent live dogfooding succeeds, while its schema and isolation invariants are preserved from Day 1:
- **Principal isolation (`PA-24`–`PA-27`):** Persistent teammates are distinct principals with immutable IDs, isolated memory/workspace/credential scopes, and isolated sandboxes. **Never** use Eve's default `subagents/` (which share the parent's tools and sandbox) for security-isolated teammates.
- **Shared Project Context (`SC1`–`SC6`):**
  - **SC1 (Publish smallest useful record):** Project membership alone grants zero read access; explicit sharing binds stable record ID, revision, approved content ref, named readers/operations, validity interval, source revisions, and grant IDs with idempotency keys.
  - **SC2 (Preserve provenance through change):** Recheck every dependency on discovery, read, retrieval, compaction, resume, and use; withdrawal blocks access immediately and invalidates caches/summaries/restores; hide titles, counts, and metadata from ineligible readers.
  - **SC3 (Wake selectively):** Atomic revision + authenticated `PA-28` event commit; pre-inference eligibility check eliminates duplicate/expired/self-caused wakes with zero tokens; primary remains default user contact.
  - **SC4 (Claim work & commit once):** Fenced lease keyed by `(project, goal, effect_id)`; atomic compare of lease, target version, dependency revisions, permissions, and shared budget at commit; consult receipts on crash before retrying.
  - **SC5 (Ask only for missing dependency):** One addressed peer question per decision revision across retries; bidirectional authority check; reject cycles/forwarding; peer may decline or stay silent; replies supply evidence without widening grants.
  - **SC6 (Prove sharing changed the outcome):** Paired ablation controls (`A43`–`A48`) verified in [ACCEPTANCE.md](ACCEPTANCE.md).
