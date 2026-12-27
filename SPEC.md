# Mirla Specification

Status: Proposed (Clean Vercel Eve v1 reset; supersedes `broomva/mirla-v0-archive` `docs/specs/personal-agent.md`, `docs/specs/personal-agent-v0.8-draft.md`, and `docs/specs/execution-frameworks.md` while preserving all `PA-01`–`PA-33`, `SC1`–`SC6`, `A1`–`A48`, and `W1`–`W13` contracts)
Reversal cost: High (one-way door on Vercel Eve `eve@1.27+` / Node `>=24` runtime, Turborepo monorepo layout, PostgreSQL + Drizzle + Better Auth schema, and dedicated single-user deployment topology; two-way door on default model slugs, channel adapters such as Kapso WhatsApp, and optional visual surfaces)
Owner: Carlos D. Escobar-Valbuena
Date: 2026-12-24

---

## Specification Index

This specification is modular so every requirement, operational contract, security boundary, design rule, and acceptance criterion stays complete, inspectable, and free of contradictions.

| Document | Role | What lives there |
|---|---|---|
| **[SPEC.md](SPEC.md)** *(this file)* | Canonical entrypoint & product contract | Objective, context, first principles, full `PA-01`–`PA-33` requirement map, non-goals, vertical slices, alternatives, drawbacks, high-level acceptance gates, and open questions |
| **[ARCHITECTURE.md](ARCHITECTURE.md)** | System & runtime specification | Turborepo + Vercel Eve `1.27+` (`Node >=24`) layout, dedicated single-user topology, PostgreSQL + Drizzle + Better Auth contracts, pre-flight budget middleware, turn-buffer `forget` scrubbing, zero-token schedules, Kapso WhatsApp channel, and persistent teams (`PA-24`–`PA-28`, `SC1`–`SC6`) |
| **[SECURITY.md](SECURITY.md)** | Trust boundaries, broker & audit | Eve App-Runtime vs. Sandbox model, closing all 7 Eve blindspots, the 7 broker & telemetry contracts (`destination.ts`, `response-filter.ts`, `mcp-oauth.ts`, PostgreSQL atomic intent/settlement & budget holds, `credential-exits` manifest), per-channel trust ledger, 2-step `__Host-` handoff, guest `"Never shared"` override, rejected patterns, and future payment/browser guardrails |
| **[DESIGN.md](DESIGN.md)** | Product experience & living world | Mirla brand identity & token system (`Newsreader`, `Geist`, colors/spacing/radii), first encounter, adaptive personality & taste, grounded event-driven presence (`PA-31`), inline editable drafts & consent cards, and Living World / Inspectable Computer contracts (`PA-29`–`PA-33`) |
| **[ACCEPTANCE.md](ACCEPTANCE.md)** | Verification & release gates | Non-blocking autonomous rails (`/correct` + `/checkable`), runnable Slice 1–4 release gates, live owner dogfood gates, slice-aligned `A1`–`A48` acceptance matrix, `C1`–`C3`, `W1`–`W13`, `SIGKILL` fault injection, `3/n` autonomy bounds, and `PA-23` / `SC6` evaluation rules |
| **[mirla.arch.yaml](mirla.arch.yaml)** | Executable 6-tier Tekton model | Typed architecture graph (`system / journey / data / infra / decisions / qualities`) + 7 CI-checked fitness rules (`tekton validate` / `tekton lint`) |

### Contents of `SPEC.md`
1. [Objective](#objective)
2. [Context & Lineage](#context--lineage)
3. [First Principles](#first-principles)
4. [Goals](#goals)
5. [Complete Product Contract (`PA-01`–`PA-33`)](#complete-product-contract-pa-01pa-33)
6. [Non-Goals](#non-goals)
7. [Design & Delivery Slices](#design--delivery-slices)
8. [Alternatives Considered](#alternatives-considered)
9. [Drawbacks & Risks](#drawbacks--risks)
10. [Acceptance Criteria](#acceptance-criteria)
11. [Open Questions](#open-questions)

---

## Objective

Build **Mirla** — a general, first-principles, proactive, always-on personal agent with its own computer — natively powered by **Vercel Eve (`eve@1.27+`, Node `>=24`)** inside a **Turborepo** monorepo with **PostgreSQL (Drizzle ORM + `postgres.js`)** and **Better Auth** wired from commit 1. Deploy first as a **dedicated single-user instance** so the owner can dogfood arbitrary real tasks on Eve's default interfaces immediately while Mirla enforces strict credential custody, atomic pre-invocation intent, hard pre-flight budget holds, silence discipline, reversible memory, and private owner auditing.

## Context & Lineage

In `broomva/mirla-v0-archive` (`v0.7-final`, commit `4f25624`, 189 PRs), Mirla validated a strong governance and broker security kernel alongside ~28.8k LOC of a custom Bun agent loop and ~86k LOC of synthetic micro-evals, while leaving Vercel Eve frozen as a mocked sidecar (`scripts/eve-compat/`, `eve@1.10.0`). Because every user-facing door stayed held, autonomous execution went into scenario-specific mocks without producing a live agent the owner could message.

This clean reset unifies every verified insight gathered across `v0.5`–`v0.8` and primary-source systems research:
- **Vercel Eve (`eve@1.27.0` bundled docs):** Provides the durable backend harness natively — filesystem-first `agent/` authoring, isolated per-session sandboxes (`Vercel Sandbox` / Docker) where `process.env` never enters `/workspace`, auto-promoted background tasks (`>120s`), durable zero-compute HITL approvals (`always()`, `once()`, `auto({ model: "typesafe-ai/jev" })`, `steered()`), `defineHook`, `defineMemoryProvider`, `defineState`, ordered route authentication (`eveChannel({ auth: [...] })`), `eve dev` TUI + Web Chat + ACP, and `@eve/self-improvement`.
- **Instinct runtime & iOS study (2026-12-23 capture):** Validates channel-agnostic *"no new interfaces"* capability parity, typed consent & inline editable draft events (`before`/`content`/`userValue`/`userEditedAt`), short-lived revocable live-event tickets bound to grant revision with dual cursors, per-channel identity trust ledgers with 2-step `__Host-` browser handoff, client-side `skip_*` privacy exclusions with `409` epoch fencing, and direct MCP OAuth 2.1 PKCE — while establishing explicit bans on `anySite`, `sandboxAccess`, TOTP-in-vault (`login.totp`), and raw thinking/screenshot leaks into conversation streams.
- **Kapso WhatsApp Cloud API (`@kapso/whatsapp-cloud-api`):** Managed WhatsApp Cloud API with pre-verified numbers, webhooks, and setup links for WABA onboarding without handing raw Meta credentials, plus coarse-grained self-describing grouped tool schemas that preserve model tool budgets.
- **Mirla `v0.8` Living World & Inspectable Computer (`PA-29`–`PA-33`):** Event-grounded presence, reversible dreaming with direct-correction precedence, task-composed previews with zero execution on open, and a distinctive hand-painted world that never gates direct chat or plain-view accessibility.

## First Principles

1. **Give the model an outcome, general capabilities, and faithful feedback (`PA-13`).** Let the model discover the method. A new user goal must normally require **no change to the agent loop**. Never build scenario-specific state machines (`travel-planner`, `pickup-notice`, etc.) inside the core runtime.
2. **Vercel Eve owns the harness; Mirla owns the governance boundary.** Never duplicate Eve's model loop, streaming, compaction, workflow pause/resume, or channel transport. Focus Mirla code on what Eve does not provide: broker custody, destination/MCP pinning, response-echo withholding, pre-flight atomic intent + hard budget holds, principal isolation, silence gating, and private owner auditing.
3. **Channel-agnostic capability parity.** Talking to Mirla via `eve dev` TUI, authenticated HTTP/Web Chat, ACP, or Kapso WhatsApp operates on the exact same authorized records, permissions, budgets, drafts, and capabilities. Adding a channel must never narrow or challenge what the agent can do.
4. **Dedicated single-user deployment before multi-tenancy.** Prove single-owner dedicated deployments (one Eve runtime, one PostgreSQL database, one isolated sandbox boundary per user) in daily live use before designing multi-tenant row-level pooling.
5. **High autonomous velocity on mechanical rails.** Agents work at full parallel speed constrained by CI-enforced `/correct` mistake-class rules and base-pinned `/checkable` slice contracts, publishing runnable live checkpoints for asynchronous owner dogfooding rather than stalling on manual micromanagement.

## Goals

1. **Idiomatically leverage Vercel Eve `1.27+` inside a Turborepo monorepo** (`apps/agent` + `packages/{db,auth,broker,memory,audit}`, Node `>=24`, Bun package manager, Biome, `turbo.json`).
2. **Wire PostgreSQL (Drizzle ORM + `postgres.js`) and Better Auth from commit 1** so local development and dedicated single-user deployments share identical persistence, transaction, and fail-closed session auth semantics (`eveChannel({ auth: [betterAuthSession(), localDev()] })`).
3. **Ship a general, immediately dogfoodable Slice 1 agent** on Eve's default interfaces with isolated sandbox execution, explicitly allowlisted general tools (`defaultTools: false`), pre-flight PostgreSQL budget holds & atomic intent/settlement records, PostgreSQL `defineMemoryProvider` (recall/capture/forget with active turn-buffer scrubbing), typed consent/draft records, and private owner auditing.
4. **Close all 7 Vercel Eve blindspots** via Mirla's cherry-picked broker and audit kernel ([SECURITY.md](SECURITY.md)).
5. **Preserve 100% of `PA-01`–`PA-33`, `SC1`–`SC6`, `A1`–`A48`, and `W1`–`W13`** across four clean, non-contradictory vertical slices ([ACCEPTANCE.md](ACCEPTANCE.md)).

## Complete Product Contract (`PA-01`–`PA-33`)

Every requirement from `v0.5`–`v0.8` is preserved below with its exact Eve + Mirla ownership and target slice. Full technical contracts live in [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [DESIGN.md](DESIGN.md), and [ACCEPTANCE.md](ACCEPTANCE.md).

### Core Personal Agent (`PA-01`–`PA-23`)

| ID | User Outcome | Core Requirement Summary | Primary Owner (Eve vs. Mirla) | Target Slice |
|---|---|---|---|---|
| **PA-01** | One primary agent across sessions & verified channels | Durable personal identity, Better Auth sessions, channel trust ledger, role-aware access, separate execution identity for delegated work | `packages/auth` + `eveChannel()` | Slice 1 (HTTP/TUI) · Slice 3 (Kapso WA) |
| **PA-02** | Control over initiative | Personal defaults, narrower per-goal grants, explicit constraints, visibility, instant zero-inference pause, revocation | `packages/auth` + Eve HITL approvals | Slice 1 |
| **PA-03** | A working directory to return to | Persistent versioned files, imports, restore, search, deliberate sharing, export; workspace survives sandbox loss | `agent/sandbox/` + `packages/db` | Slice 1 (core) · Slice 3 (sharing) |
| **PA-04** | A computer for unfamiliar problems | Isolated Bash & code execution (`Vercel Sandbox` / Docker), bounded resources, zero `process.env` in `/workspace`, brokered external access | Eve Sandbox + `packages/broker` | Slice 1 |
| **PA-05** | Useful, inspectable deliverables | Editable reports, spreadsheets, code, scripts with provenance, reproducible steps, immutable revisions, and delivery controls | Eve tools + `packages/db` + `packages/audit` | Slice 1 |
| **PA-06** | Inspectable, correctable memory | Distinct working context, private long-term memory, shared knowledge, decisions, preferences, correction history, instant `forget` (including turn-buffer scrub) | Eve `defineMemoryProvider` + `packages/memory` | Slice 1 |
| **PA-07** | Improves with experience | Reflection/dreaming, grounded behavioral learning, versioned skills with held-out tests & rollback; separate shared procedures from private adoption | `agent/skills/` + `@eve/self-improvement` + `packages/memory` | Slice 2 |
| **PA-08** | Work continues without repeated prompting | Durable goals/mandates, checkpoints, retries, independent time/event resumption, shared eligibility checks | Eve Workflow SDK + `defineState` + `packages/db` | Slice 1 (turns) · Slice 2 (mandates) |
| **PA-09** | Self-managed follow-ups | Single checks, watches, recurring routines, behavior-derived proposals, timezone-aware timing, stop conditions, per-adopter control | Eve `agent/schedules/` + `packages/db` | Slice 2 |
| **PA-10** | Fewer, more useful interruptions | Separate wake, work, and notify decisions; quiet hours, batching, backoff, topic-decline suppression, zero unsolicited noise | Pre-inference schedule check + `notify_owner` gate | Slice 2 |
| **PA-11** | Controllable operating cost | Hard person & workspace budgets across interactive, autonomous, reflection, tool, and compute work; pre-flight middleware reserve & unknown holds | `packages/broker` + `LanguageModelMiddleware` + `packages/db` | Slice 1 |
| **PA-12** | Auditable assistant | Tamper-evident decision receipts, private read-only owner-audit export, operator trace separation, visible failure/uncertainty states | Eve `defineHook` + `packages/audit` | Slice 1 |
| **PA-13** | Solves unscripted problems | One general Eve model–tool loop, user steering, discoverable skills/connections, outcome-based verification | Eve `defineAgent` (`defaultTools: false` + allowlist) | Slice 1 |
| **PA-14** | Right context across turns, restarts & models | Scoped retrieval, incremental deltas, loss-aware compaction, ephemeral memory injection, versioned caches invalidated on edit/revocation/erasure | Eve context control + `packages/memory` | Slice 1 |
| **PA-15** | Adaptable personal computer & broker | Reproducible environments, broker-custodied credentials, pinned destinations, staged response-echo withholding, clean teardown | Eve Sandbox + `packages/broker` | Slice 1 (sandbox/intent) · Slice 2 (egress/echo) |
| **PA-16** | Coherent progress across channels & concurrent work | Live steering priority, cancellation, fenced leases, conflict preservation, crash recovery from uncertain effects, responsive chat | Eve Workflow + `packages/broker` + `packages/db` | Slice 1 (core) · Slice 2 (leases) |
| **PA-17** | Timely work without task or charge storms | Authenticated event dedup, per-resource ordering, coalescing, self-effect tagging, bounded fan-out, **zero-token 24h idle**, client-side `skip_*` epoch sync | `packages/db` + Eve schedules/hooks | Slice 2 (coalescing/idle) · Slice 3+ (`skip_*` sync) |
| **PA-18** | Unified control across channels | Inspect, steer, correct, revoke, export, and audit the exact same PG state across TUI, HTTP/Web, and WhatsApp; cross-device draft conflict preservation | `packages/auth` + `packages/audit` + `agent/channels/` | Slice 1 (Eve) · Slice 3 (Kapso WA & sync) |
| **PA-19** | Domain & model upgrade continuity | Portable PG state independent of provider continuation tokens, removable plugins/connections, comparative upgrade checks & rollback | `packages/db` + AI Gateway + Eve `set model` | Slice 2 |
| **PA-20** | Provider portability & remote MCP custody | Discoverable MCP tools/resources, OAuth 2.1 + PKCE `S256` inside broker, scoped HTTP operations, authenticated domain events | `packages/broker` (`mcp-oauth.ts`, `destination.ts`) + `agent/connections/` | Slice 2 |
| **PA-21** | Responsibility across interruptions | Multi-day mandates surviving restarts, independent clocks, portable checkpoints, verified progress | Eve Workflow + `packages/db` | Slice 2 |
| **PA-22** | Adaptive effort | Model-directed resource/reasoning choices with bounded renewal under shared budget ceilings | Eve model tiers + `packages/broker` | Slice 2 |
| **PA-23** | Measurable improvement across domains | Independent outcome checks, sealed transfer separate from calibration, separate quality/safety/cost dimensions (no scalar compensating regressions) | [ACCEPTANCE.md](ACCEPTANCE.md) | Slice 4 |

### Persistent Agent Teams & Shared Project Context (`PA-24`–`PA-28`, `SC1`–`SC6`)

| ID | User Outcome | Core Requirement Summary | Ownership | Target Slice |
|---|---|---|---|---|
| **PA-24** | Named persistent teammates | Person-owned roster, one primary, immutable agent IDs, reversible pause/transfer/retire (name reuse never revives old rights) | `packages/db` + `packages/auth` | Slice 4 |
| **PA-25** | Bounded agent creation | Explicit creation authority, proposal-only without grant, idempotent slot racing, concurrent limits | `packages/db` + Eve HITL | Slice 4 |
| **PA-26** | Private until explicitly shared | Isolated memory, files, skills, credentials, and sandboxes per agent (**never** use Eve's default shared-sandbox `subagents/` for security-isolated teammates) | Dedicated Eve agent/sandbox boundary + `packages/auth` | Slice 4 |
| **PA-27** | Bounded delegation | Delegations share parent ceilings without multiplying authority/spend; fence obsolete peer results after user steering | `packages/broker` + `packages/db` | Slice 4 |
| **PA-28** | Coordinated contact & silence | Authenticated inter-agent envelopes, selective wakes (`SC1`–`SC6`), person-wide interruption limits honored across all agents | `packages/db` + `packages/audit` | Slice 4 |

### Living World & Inspectable Computer (`PA-29`–`PA-33`)

| ID | User Outcome | Core Requirement Summary | Ownership | Target Slice |
|---|---|---|---|---|
| **PA-29** | A world with memory | Versioned personal landscape with opaque seed, stable landmarks, direct chat in 1 action, plain-view parity, zero tokens on navigation/idle | [DESIGN.md](DESIGN.md) | Slice 4 |
| **PA-30** | Embodied agents & inhabitants | Recognizable white thrush (golden bill & orbital ring) + residents/visitors/ambient life; visual previews allocate no authority | [DESIGN.md](DESIGN.md) | Slice 4 |
| **PA-31** | Presence grounded in events | One verified event state (`idle`, `running`, `awaiting_consent`, `paused`, `uncertain`, `completed`) feeds all surfaces; never infer progress from timers | `agent/hooks/` + `packages/audit` (data Slice 1; UI Slice 4) | Slice 1 (events) · Slice 4 (UI) |
| **PA-32** | Dreaming & reversible personalization | Evidence-linked suggestions with undo/dismiss/pause; direct correction takes precedence; forgetting invalidates all dependent motifs/caches | `packages/memory` + [DESIGN.md](DESIGN.md) | Slice 2 (memory) · Slice 4 (world) |
| **PA-33** | Task-composed inspectable workspace | Preview exact file/execution revisions from chat or workspace with zero execution on preview; separate sandbox approval to run; safe channel fallback | `packages/audit` + [DESIGN.md](DESIGN.md) | Slice 1 (data) · Slice 4 (UI) |

## Non-Goals

These are explicitly declined so Mirla stays lean, secure, and focused on real user value:

- **Building a custom model, streaming, compaction, or turn-execution loop:** Vercel Eve and the AI SDK own conversation turns, streaming, compaction, background task promotion, and durable workflow pauses.
- **Multi-tenant shared infrastructure in v1:** Dedicated single-user deployments come first; multi-tenant pooling is deferred until dedicated single-user operations are proven in daily use.
- **Re-importing the 86k LOC synthetic eval harness from `broomva/mirla-v0-archive`:** Mock scenario state machines (`travel-planner`, `pickup-notice`, etc.) stay archived. Verification uses real Eve execution, security red-controls, and real dogfooding.
- **Unsafe credential shortcuts:** Permanently reject `auth: none` on non-local binds, `defaultTools: true`, Instinct's `anySite` / `sandboxAccess`, TOTP/2FA seed custody (`login.totp`), raw thinking/screenshot leaks into user streams, and persistent browser sessions surviving task end.
- **Engagement mechanics or marketplace scope:** No streaks, absence guilt, gamified rewards, or public asset marketplaces.

## Design & Delivery Slices

Full technical design lives in **[ARCHITECTURE.md](ARCHITECTURE.md)**, **[SECURITY.md](SECURITY.md)**, and **[DESIGN.md](DESIGN.md)**. Delivery is strictly vertical so every slice ships something runnable and dogfoodable:

1. **Slice 1 · Live General Eve Agent (`apps/agent` + `packages/{db,auth,broker,memory,audit}`):**
   - Turborepo monorepo (`Node >=24`, Bun workspace, Biome), `eve@1.27+` standard `agent/` layout, real AI Gateway model wrapped with pre-flight budget `LanguageModelMiddleware`, isolated per-session sandbox, explicitly allowlisted general tools (`defaultTools: false`), PostgreSQL (Drizzle + `postgres.js`) + Better Auth wired into `eveChannel()`, atomic PG `operation_intent` + `operation_settlement` + hard budget holds, PG `defineMemoryProvider` (recall/capture/forget with session turn-buffer scrub), typed consent & inline-draft records, grounded presence events (`PA-31`), and private owner-audit export (`PA-12`).
   - **Checkpoint:** Live runnable agent on Eve's default interfaces (`eve dev` TUI / authenticated HTTP & Web Chat) + dedicated single-user deployment benchmark.
2. **Slice 2 · Brokered External Connectors, Proactive Schedules & Dreaming:**
   - Cherry-pick `destination.ts`, `response-filter.ts`, and `mcp-oauth.ts` from `broomva/mirla-v0-archive` (`v0.7-final`) into `packages/broker` + concise `credential-exits` manifest; wire `agent/connections/` (OAuth 2.1 PKCE, multi-account routing), `agent/schedules/` (zero-token pre-inference eligibility check, silence-gated `notify_owner`, quiet hours, coalescing), and reversible dreaming + versioned skills (`PA-07`, `@eve/self-improvement`).
   - **Checkpoint:** Live external read-only connector and silence-gated proactive schedule verified end-to-end.
3. **Slice 3 · Kapso WhatsApp Channel, Cross-Device Continuity & `skip_*` Sync:**
   - Add `agent/channels/whatsapp.ts` via **Kapso** (`@kapso/whatsapp-cloud-api`, constant-time webhook verification, per-channel identity trust ledger, 2-step `__Host-` browser handoff requiring owner auth), cross-device draft conflict handling (`C1`), revocable live wakeup tickets (`C2`), and `409` epoch-fenced client-side `skip_*` privacy exclusions (`C3`).
   - **Checkpoint:** Live WhatsApp messaging with 100% capability parity to Slice 1/2 interfaces.
4. **Slice 4 · Isolated Persistent Agent Teams (`PA-24`–`PA-28`, `SC1`–`SC6`) & Living World UI (`PA-29`–`PA-33`):**
   - Isolated multi-agent roster (distinct principals/sandboxes), shared project records & peer questions (`SC1`–`SC6`), comparative `PA-23` transfer evaluations, and the optional hand-painted Living World & inspectable workspace UI ([DESIGN.md](DESIGN.md)).

## Alternatives Considered

### Alternative 1 · Start on local SQLite (`node:sqlite`) and migrate to PostgreSQL + Better Auth later
- **Why rejected:** Forces a high-churn schema, transaction, and auth rewrite as soon as we test dedicated single-user deployments. Wiring PostgreSQL (Drizzle + `postgres.js`) and Better Auth (`packages/auth`) from commit 1 keeps local dev and production structurally identical with low setup overhead (1-command local Postgres).

### Alternative 2 · Two-process runtime split (Node 24 Eve front door + separate Bun broker daemon) from Day 1
- **Why rejected:** Operating two JS runtimes, two DB drivers, and an internal RPC contract before single-user dedicated deployments are validated recreates the exact friction that stalled `scripts/eve-compat/`. In dedicated single-user mode, the deployment + isolated Eve sandbox already separates `/workspace` from `process.env`. Moving `packages/broker` behind a Unix-socket daemon later remains a **two-way door** behind its TypeScript interface.

### Alternative 3 · Keep the custom Bun agent loop (`broomva/mirla-v0-archive`) and drop Vercel Eve
- **Why rejected:** Duplicates Eve 1.27's durable workflows, zero-compute HITL approvals, sandbox lifecycle, background tasks, memory provider contract, hooks, TUI/HTTP/Web channels, and ACP — and empirically pulled 134 PRs into custom harness plumbing instead of a runnable agent.

### Alternative 4 · Multi-tenant SaaS from Day 1
- **Why rejected:** Row-level multi-tenant pooling increases security blast radius and operational complexity before single-user economics, latency, and daily usefulness are proven. Dedicated single-user deployments give process, database, and sandbox isolation by construction.

## Drawbacks & Risks

- **Local Postgres prerequisite:** `eve dev` requires a running local PostgreSQL instance (mitigated via a single `docker compose up -d` / disposable local Postgres script and automatic Drizzle migrations).
- **Upstream `eve` cadence:** `eve` moves rapidly (`1.10` → `1.27`, Nitro RC); mitigated by pinning exact `eve` versions in `apps/agent/package.json` and gating upgrades on `eve info --json`, `eve build`, and live smoke tests.
- **Per-user dedicated deployment baseline cost:** One runtime + one Postgres instance per user has a higher fixed floor than multi-tenant pooling; Slices 1–2 explicitly measure real per-user cost and provisioning time before deciding if/when multi-tenancy is warranted.
- **In-process broker boundary in single-user mode:** Trusted tool handlers and broker code share the Node `>=24` app process (while shell execution stays isolated in Eve's sandbox); strict `defaultTools: false`, static credential-exit checks, and staged response-echo withholding remain mandatory so model outputs never see secrets.

## Acceptance Criteria

Full release gates (`G1`–`G6`), `/correct` + `/checkable` rails, and slice-aligned `A1`–`A48` / `C1`–`C3` / `W1`–`W13` criteria live in **[ACCEPTANCE.md](ACCEPTANCE.md)**. Slice 1 is complete only when all six gates pass on clean `main`:

1. `bun install --frozen-lockfile && bunx turbo run lint typecheck build` exits `0` on Node `>=24`.
2. `cd apps/agent && npx --no-install eve info --json` exits `0` with `"status": "ready"`, `"diagnostics": { "errors": 0 }`, `defaultTools: false`, and Better Auth registered on `eveChannel()` (zero `auth: none` routes).
3. `cd apps/agent && npx --no-install eve build` exits `0` and produces a runnable production bundle on Node `>=24`.
4. `bunx turbo run test` passes `100%` against a clean PostgreSQL instance (`0` skipped security tests).
5. Security kernel red-controls pass `100%`: unauthenticated requests fail closed (`401`), pre-flight budget middleware blocks inference when paused/exhausted (`0` tokens), 4-boundary crash/rollback tests on PostgreSQL `operation_intent` + `operation_settlement` + `budget_account` produce `0` duplicate submissions and `0` stranded holds, `forget` purges memory and rotates/scrubs active Eve session checkpoints, and owner-audit exports redact secrets and exclude operator traces.
6. **Live Runnable Checkpoint (`G6`):** Slice 1 ships a live runnable agent (local `eve dev` + dedicated single-user deployment) passing `checkable.py replay` and `correct.py check --ci --base origin/main` for owner dogfooding on arbitrary real tasks.

## Open Questions

1. **Primary host for dedicated single-user deployment (Vercel + Neon Postgres vs. Railway + Railway Postgres):** Eve integrates natively with Vercel (`eve deploy`, Vercel Sandbox, Workflow SDK, AI Gateway), while Broomva's default server host is Railway. Resolution path: benchmark both during Slice 1 deploy verification on cold start, sandbox reliability, Workflow SDK parity, and monthly per-user cost.
2. **Default AI Gateway model slugs in `apps/agent/agent/agent.ts`:** Resolution path: pick primary + fallback slugs when scaffolding Slice 1 (two-way door via `eve set model`).
3. **Future guest access & multi-person sharing (`PA-01`, `PA-03`, `PA-18`, `PA-26`):** Data model supports per-channel trust, `share_grant`, and `"Never shared"` exclusions from Slice 1, while live guest access and multi-person artifact sharing stay gated on the security controls in [SECURITY.md](SECURITY.md) and Slice 3+ verification (`A25-sharing`).
