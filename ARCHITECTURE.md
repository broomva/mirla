# Mirla Architecture Specification

Parent spec: **[SPEC.md](SPEC.md)** · Security: **[SECURITY.md](SECURITY.md)** · Design: **[DESIGN.md](DESIGN.md)** · Verification: **[ACCEPTANCE.md](ACCEPTANCE.md)**

## Contents
1. [Monorepo & Toolchain](#1-monorepo--toolchain)
2. [Vercel Eve Authoring Architecture](#2-vercel-eve-authoring-architecture)
3. [Dedicated Single-User Deployment Topology](#3-dedicated-single-user-deployment-topology)
4. [PostgreSQL, Drizzle & Better Auth Data Contracts](#4-postgresql-drizzle--better-auth-data-contracts)
5. [Pre-Flight Budget Interception & Zero-Token Scheduling](#5-pre-flight-budget-interception--zero-token-scheduling)
6. [Memory, Turn-Buffer Scrubbing, Dreaming & Skill Evolution](#6-memory-turn-buffer-scrubbing-dreaming--skill-evolution)
7. [Steering, Coalescing, Adaptive Effort & Cross-Device Continuity](#7-steering-coalescing-adaptive-effort--cross-device-continuity)
8. [WhatsApp Channel Contract (Slice 3)](#8-whatsapp-channel-contract-slice-3)
9. [Persistent Agent Teams & Shared Project Context (Slice 4)](#9-persistent-agent-teams--shared-project-context-slice-4)

---

## 1. Monorepo & Toolchain

The following tree describes the target. L01 starts with one closed app. Add directories only when their first real consumer lands.
- **Runtime.** Use an exact Node 24 patch for Eve, packages and integration tests. Never execute Eve with Bun or import `Bun.sql` or `bun:sqlite` into runtime code. Eve 1.27.0 is the inspected reference, not a floating minimum.
- **Package manager & static tooling:** Bun (`bun install --frozen-lockfile`, `bun.lock`) for fast workspace installs; **Biome** for formatting and linting; **TypeScript** strict mode (`tsc --noEmit`); **Turborepo** (`turbo.json`) orchestrating `lint`, `typecheck`, `build`, `test`, and `dev`.

D04 records package versions, registry integrity, publish dates, the seven-day minimum age decision for the complete dependency closure, Bun version and lock, Node, platform, Eve, AI SDK, Workflow SDK, World, database driver and auth adapter. Compare the dry run to registry timestamps and reproduce a frozen install in a clean directory. Reject a missing or too-new dependency even if the resolver selected it. Requalify the effective tool graph, auth, cancellation, replay and compaction on each change.

```text
mirla/
├── turbo.json                  # Remote/local cached pipelines: lint, typecheck, build, test, dev
├── package.json                # Workspaces: ["apps/*", "packages/*"], engines.node >= 24
├── biome.json                  # Shared formatting & lint rules
├── CONTRACTS.md                # Operation, recovery and interface contracts
├── EXECUTION.md                # Work units and live issue links
├── .github/workflows/check.yml # Specification verification
├── scripts/                    # Static checker and mutation controls
├── SPEC.md                     # Canonical product specification & index
├── ARCHITECTURE.md             # System & runtime specification (this file)
├── SECURITY.md                 # Trust boundaries, credential broker & audit
├── DESIGN.md                   # Product experience, visual identity & living world
├── ACCEPTANCE.md               # Release gates, A1–A48, C1–C3, W1–W13, SC6 & rails
├── mirla.arch.yaml             # Executable 6-tier Tekton architecture model + fitness rules
├── apps/
│   └── agent/                  # Canonical Vercel Eve app (Node >=24, pinned Eve)
│       ├── package.json        # Pinned exact eve version (e.g. "eve": "1.27.0")
│       ├── tsconfig.json
│       └── agent/
│           ├── agent.ts        # defineAgent({ model: withBudgetGuard(model), defaultTools: false, ... })
│           ├── instructions.md # General first-principles contract, silence & consent rules
│           ├── tools/          # Explicitly allowlisted Eve sandbox tools + grouped Mirla tools
│           ├── skills/         # On-demand markdown skills (general, user-extensible)
│           ├── hooks/          # Optional event observations, never recovery authority
│           ├── channels/       # eve.ts (owner session only); Slice 3: whatsapp.ts (C01 selection)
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

## 2. Vercel Eve Authoring Architecture

The middle column is Mirla policy. Verify against the selected bundle and a running build. The final column records limitations of the 1.27.0 reference.

| Surface | Required adapter behavior | What to test |
|---|---|---|
| `defineAgent` | Admit one approved model route, with `defaultTools: false`. Inventory every reachable action, including generated tools, skills, connections, child agents and fallback. | Compare generated registry and actual invocation with a deny manifest. Disabling defaults alone cannot establish closure. |
| Sandbox | Offline Docker locally or a separately qualified microVM, bounded process, memory, storage, time, I/O and network. | Prove no host mounts, credentials, network or persistent cross-session state. |
| Tools | Opt in only necessary general primitives. Validate grants, immutable inputs and work roots at use. | Shell, file and task helpers must all stay inside the isolated boundary. |
| Background tasks | Track promotion by task ID and fencing revision. Capture result, stop and collect after lease loss. | Promotion beyond 120 seconds depends on tool and runner support. Test both outcomes, cancellation and late results. |
| Approvals | Bind one action per consent. Keep automatic classifiers off by default. | `once()` may cover a session. Steering has limited scope. Automatic review can disclose tool data to another model and consume budget. Independent sibling calls can proceed. No helper grants authority. |
| `defineState` | Store minimal recoverable references. | Verify reconstruction without provider continuation. |
| `defineMemoryProvider` | Treat recall as retained data. | Slot messages can have user role, and empty later recall can leave an earlier slot in history. Inspect the next actual outbound context. |
| `defineHook` | Observe saved events opportunistically. | Hooks can be lost after persistence. Rebuild from ledger, leases and receipts with every hook suppressed. |
| `eveChannel` | Implement `betterAuthSession()` in the application. Verify identity, requested session ownership and current role before admission. | Terminal rejection on invalid, absent or revoked authority. Test reconnect, forwarded headers, alternate routes and session substitution. |
| Self-improvement | Off by default. Allow only scoped, budgeted proposals and explicit promotion. | Inspect actual exports and the no-change path. |

Exclude `localDev()` from every owner profile. An isolated development profile may use loopback only, no proxy, no owner data or privileges and no external effects. Never continue a failed owner check into a weaker authenticator.

## 3. Dedicated Single-User Deployment Topology

Dedicate one logical deployment and data boundary to each owner. Begin with one trusted Node application for the limited L09 proof. Workflow workers and sandbox processes can coexist. Before the private pilot enforce the separate signer and witness boundaries in [Security](SECURITY.md#custody). Concurrent invocations must still share one admission transaction per attempt. The [architecture graph](mirla.arch.yaml) models the private deployment. Its runtime boundaries name credential domains. They may share hardware only if isolation is independently verified. The app commits intent and may signal provider dispatch only by authenticated attempt reference. Local sandbox startup and artifact release remain separate app operations after admission, each with its own current fence check. Neither receives provider credentials.

Only the submission process can invoke `claim_proc`. PostgreSQL checks the committed row against current grant and intent, then records one exclusive `e_claim` per attempt. The dispatcher checks the returned scope against the exact request before calling the signer. Neither calls back into app authorization. Independent verification reads restricted receipts. A separate append-only store retains signed checkpoints. No application credential can replace them. L09 may share the app process for its invented-input probe but never qualifies this deployment.

The [owner control interface](CONTRACTS.md#controls) remains available without inference.

- **Workflow World.** Local defaults are disposable. Self-hosted durable runs require an explicit compatible PostgreSQL World, schema bootstrap, isolated role and pool, authenticated internal callbacks, queue recovery, encryption keys, rotation and retention. A managed World must pass equivalent replay and deletion tests. Deny public access to internal operational routes.
- **Data plane.** Separate app tables, Workflow storage, immutable object versions, ephemeral scratch and minimized traces. Limit connections across web, background and recovery pools with capacity reserved for stop and inspection. Record restore order and key custody. Separate signer, dispatcher, recovery and read-only observer privileges.
- **Release.** [Host rehearsals](CONTRACTS.md#host) compare startup, spend, idle, restoration and cancellation. Drain or quarantine incompatible sessions before an upgrade. Recover from approved facts, never an unverified continuation. A stranded session is visible and cannot resubmit work.

## 4. PostgreSQL, Drizzle & Better Auth Data Contracts

PostgreSQL (Drizzle and `postgres.js`) owns business state, with a compatible Better Auth adapter. Keep durable byte references and independently verifiable digests in PostgreSQL. Apply least-privilege roles and transactional migrations. Introduce each later table with its first consumer.

### Core Tables (Slice 1 Foundation, Schema-Ready for Slices 2–4)
- **Identity & Auth (`packages/auth`):** Better Auth core tables (`user`, `session`, `account`, `verification`), plus Mirla extensions:
  - `channel_identity`: `(id, user_id, channel, external_endpoint, trust_level, first_seen_at, last_seen_at, confirmed_at, locked, revoked_at)` — per-channel identity trust ledger.
  - `handoff_token`: `(id, user_id, scope, action_ref, target_url, revision, confirmed, expires_at, consumed_at)` — 2-step `__Host-` browser handoff state (see [SECURITY.md](SECURITY.md) §3).
  - `authority_grant`: `(id, user_id, agent_id, scope, capability, destination_class, revision, ceiling_minor, currency, rate_version, expires_at, revoked_at)` — narrower per-goal/connector grants with monotonic revision numbers.
- **Workspace & Artifacts (`PA-03`, `PA-05`):**
  - `workspace_artifact` & `artifact_revision`: stable artifact ID, immutable content-addressed revisions, provenance (generating code, input revisions, runtime manifest), owner, explicit share grants (`share_grant` naming exact revision + audience; new revisions stay private).
- **Atomic Intent, Settlement & Budget Ledger (`packages/broker`, `PA-11`, `PA-15`, `PA-16`):**
  - `budget_account` stores integer maxima, currency, rate version, distinct admitted runs, settlements and open reservations. Unknown holds are a subset of open exposure.
  - `operation_intent` is immutable and unique per owner and logical operation. Bind the canonical fingerprint, actor, current revisions, route and audience. `operation_attempt` distinguishes billable tries under durable call IDs. `dispatch_outbox` and fencing claims survive workflow replay.
  - `operation_settlement` keeps append-only evidence and enforces one terminal transition per attempt with the balance update. Preserve effect deduplication across attempts. Approval consumption, intent, reservation and outbox commit together. [Transaction contract](CONTRACTS.md#account) defines locking and reconciliation.
- **Interaction, Consent, Drafts & Presence (`PA-12`, `PA-16`, `PA-18`, `PA-31`):**
  - The `packages/db` transaction writes `interaction_event` in the same commit as the change it records. A hook may observe the result but cannot author history. Append scoped causes, edits, consent, attribution and tombstones with actor, audience, source revisions, typed state and protected payload references. Keep secret or erasable data outside immutable metadata.
  - `presence_state` is a read-only projection of committed evidence plus current leases and observer coverage. Report work, billing, publication and delivery separately per [projection contract](CONTRACTS.md#initiative).
- **Memory, Dreaming & Skills (`packages/memory`, `PA-06`, `PA-07`, `PA-32`):**
  - `memory_entry`: `(id, user_id, agent_id, kind [fact|preference|correction|decision|unfinished], content, source_ref, source_user_event_id, source_span, provenance_kind, endorsement_event_id, endorsed_at, confidence, never_shared, supersedes_id, erased_at)` — standing rules/preferences require `source_user_event_id` + verbatim `source_span` verified in code against a user-authored `interaction_event`.
  - `decision_record` preserves public decision facts, alternatives, observed evidence and source IDs independently of compaction. Never store private reasoning. Recheck underlying originals and authority before use.
  - `dream_proposal`: `(id, user_id, category, evidence_refs, counterexamples, confidence, status [proposed|accepted|dismissed|undone], undo_payload, expires_at)`.
  - `skill_version`: `(id, owner_id, slug, version, shared_scope, manifest, test_receipt, pinned_by_user, rolled_back_at)`.
- **Mandates, Events & Schedules (`PA-08`–`PA-10`, `PA-17`, `PA-21`):**
  - `mandate` & `schedule_watch`: standing goals, timezone, quiet hours, next eligible condition, stop condition, silence backoff state, topic-decline flags.
  - `domain_event` deduplicates authenticated inputs per owner, connection, source and event ID with fingerprint, resource order, epoch and self-effect lineage. Reject changed payloads on key reuse.

## 5. Pre-Flight Budget Interception & Zero-Token Scheduling

Every path follows [admission and recovery](CONTRACTS.md#account). Hooks supply observations only.

1. Authenticate before a turn. Check pause, active mandate, lease and budget without inference. Reserve a separate non-model path for pause, cancel, revoke, inspect and reconcile.
2. The model middleware checks authorization at generation and stream start against durable attempt records. AsyncLocalStorage may cache correlation only. Cover compaction, embeddings, approval review, background work, fallbacks, reflection and retries. Disable a path if hidden calls cannot be bounded. Compare independent transport counts with ledger attempts under interruption.
3. Recheck current authority and reserve before starting compute, a tool or an external request. At dispatch and publication verify lease, resource, grant, recipient and draft revisions again. An accepted provider operation can be charged even if local release is forbidden. See [five crash cuts](CONTRACTS.md#recovery).

### Zero-Token Pre-Inference Scheduling & Silence Suppression (`PA-10`, `PA-17`, `A10`)
- A `defineSchedule` handler runs deterministic TypeScript and transactional eligibility checks before starting any model turn. Recheck active mandate, deadline, deduplication, self-effects, material change, pause, allowance and lease. Record skip reasons without launching compute. Coalesce equivalent observations only.
- **Positive-evidence deadlines & external dead-man's switch:** Scheduled watches evaluate to three explicit states — `satisfied`, `pending` (until deadline + grace), or `failed` (missing positive evidence after deadline + grace, never mistaking an unexecuted job for "no errors"). Test an independent heartbeat with a local observer. Enable external monitoring only for an approved destination and payload. An unavailable observer leaves health unknown even when a deadline fails.
- Keep autonomous results private by default. Disable automatic channel replies. A proposed `notify_owner` request needs independent contact policy, person-wide allowance and a verified destination. Preserve private results when contact is suppressed.
- Observe runtime heartbeat, authorized context references, minimized proposal disposition and independent outcome separately. Keep raw proposals and credentials out of ordinary telemetry. A monitoring gap cannot prove silence.

## 6. Memory, Turn-Buffer Scrubbing, Dreaming & Skill Evolution

- **Separation of memory tiers (`PA-06`, `PA-14`):** Working context (Eve turn buffer) stays distinct from private long-term memory (`memory_entry`), shared project records (`SC1`), and unfinished mandates.
- **Direct correction, instant `forget` & active Eve turn-buffer scrubbing (Blindspot #6, `A16`, `A37`):**
  - Direct user corrections (`kind = 'correction'`) and inline draft edits (`user_value !== proposed_content`) override inferred habits.
  - Classify direct statements, quotations, imports and suggestions. Only an authenticated, explicit instruction may endorse itself. Otherwise bind a separate affirmative owner event to the exact source digest, scope and revision. Retain its server timestamp. Missing, deleted, ambiguous or superseded evidence makes the rule inactive.
  - A user event and source span establish provenance only. Quoted, pasted or imported instructions need explicit endorsement before adoption. Never derive grants from content.
  - Append source links on capture. On withdrawal immediately fence reads, in-flight commits and old sessions, then verify deletion separately. Retire rather than edit signed provider history. Create a clean session from still-authorized originals and test pre- and post-commit interruption per [erasure protocol](CONTRACTS.md#sync).
- **Compaction.** Preserve decisions, unresolved work, correction, current artifact and deadlines as typed records before relying on summaries. Recover across two compactions, failure and a smaller window with no stale replay.
- **Dreaming & Skill Evolution (`PA-07`, `PA-32`, Slice 2):**
  - Reflection/dreaming runs only within explicit budget and permission triggered by authorized work or new evidence — **never** on idle time alone.
  - Candidate skills record provenance, intended scope, permissions, examples, counterexamples, and held-out tests. Promotion requires passing held-out checks; rollback restores the pinned prior version.
  - **Hard authority boundary:** The agent may evolve notes, scripts, retrieval preferences, and private skills; **authority stays outside the agent** (identity, policy, spending limits, credential access, isolation, retention, mandatory gates, external recipients, and shared-skill approval).

## 7. Steering, Coalescing, Adaptive Effort & Cross-Device Continuity

- **Live steering.** Prioritize direct communication. Only a targeted change bumps the affected mandate revision and fences obsolete descendants. Answer unrelated questions while peers remain busy. Reconcile late charges separately.
- **Event coalescing (`PA-17`, `A23`):** Deduplicate events by `(source, event_id)`, coalesce bursts per `(mandate, resource)` without dropping distinct obligations or deadlines, and tag Mirla's own writes so saving an artifact never recursively wakes its own watch.
- **Adaptive effort (`PA-22`, `A32`, Slice 2):** Simple queries answer directly with zero unnecessary tool calls (`A13`); hard tasks may request higher model reasoning tiers or background sandbox compute within shared PostgreSQL budget ceilings.
- **Conversation continuity across devices & channels (`PA-18`, Slice 3+):**
  - Record each request, wake, queued reply, provider acceptance and delivery receipt separately. A queued reply can still fail. Keep delivery unknown until independent confirmation.
  - Treat live wakeups as content-free invalidation hints (`C2`). Bind short-lived tickets to `(user_id, audience, grant_revision)`. Stop on revocation and discard stale partial state. On reconnect authorize a snapshot and replay appends, edits and deletions by commit position within the current scope epoch. Never advance on timestamps or sequence allocation alone. See the [cursor experiment](CONTRACTS.md#sync).
  - Unsent draft edits stay private across reconnects; if two devices edit the same draft, preserve both authorized versions and require fresh consent before sending (`C1`).
  - **Client-side `skip_*` exclusion sync (Slice 3+, `C3`):** Foreground and chunked history sync endpoints bind to a single sync epoch (`409 Conflict` returns `{ epoch, skip_* }` so `"Never shared"` sources are filtered **before** leaving the device, and re-enforced on receipt).

## 8. WhatsApp Channel Contract (Slice 3)

- C01 compares direct Meta and Kapso. Select at most one authorized adapter and disable default responses. Apply endpoint-specific privilege limits to the same underlying records. Bind one sender account, verified recipient, permitted messaging window or approved template and stable operation ID. Reconcile callbacks by independent provider reference. Unknown acceptance blocks automatic resend.
- **Ingress security:** Constant-time HMAC webhook signature verification, `(source, message_id)` replay deduplication, and `channel_identity` lookup/trust verification before waking a turn.
- **Onboarding.** Verify sender ownership in the approved provider flow. For the Kapso candidate test Setup Links. Never paste raw tokens into prompts or chat.
- **Tool ergonomics.** Expose only the authorized actions through a compact, typed channel interface. Never let a model switch providers.
- **Approval & workspace links over WhatsApp:** Any link sent to WhatsApp pointing to a web approval or artifact view uses the 2-step `__Host-` handoff contract ([SECURITY.md](SECURITY.md) §3).

## 9. Persistent Agent Teams & Shared Project Context (Slice 4)

Qualify team work after P11. The remote channel can qualify independently. Neither releases the product UI.
- **Principal isolation.** Use distinct principals, immutable IDs and isolated credentials, workspaces, memory and sandboxes. Neither a root copy nor a declared subagent proves isolation.
- **Shared Project Context (`SC1`–`SC6`):**
  - **SC1 (Publish smallest useful record):** Project membership alone grants zero read access; explicit sharing binds stable record ID, revision, approved content ref, named readers/operations, validity interval, source revisions, and grant IDs with idempotency keys.
  - **SC2 (Preserve provenance through change):** Recheck every dependency on discovery, read, retrieval, compaction, resume, and use; withdrawal blocks access immediately and invalidates caches/summaries/restores; hide titles, counts, and metadata from ineligible readers.
  - **SC3 (Wake selectively):** Atomic revision + authenticated `PA-28` event commit; pre-inference eligibility check eliminates duplicate/expired/self-caused wakes with zero tokens; primary remains default user contact.
  - **SC4 (Claim work & commit once):** Fenced lease keyed by `(project, goal, effect_id)`; atomic compare of lease, target version, dependency revisions, permissions, and shared budget at commit; consult receipts on crash before retrying.
  - **SC5 (Ask only for missing dependency):** One addressed peer question per decision revision across retries; bidirectional authority check; reject cycles/forwarding; peer may decline or stay silent; replies supply evidence without widening grants.
  - **SC6 (Prove sharing changed the outcome).** Compare solo, parent-mediated delegation, records only and records plus addressed questions. Randomize matched order and inspect actual recovered results, cost, primary responsiveness and elapsed silence in each arm per [A48](ACCEPTANCE.md).
