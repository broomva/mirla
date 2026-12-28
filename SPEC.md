# Mirla Specification

Status: Proposed v1 design. This repository specifies a target. No runtime, real-model qualification, private pilot or production release is established by these documents.
Reversal cost: High for durable identity, data rights, operation identity and historical receipts. Rehearse migration before changing them. Runtime versions, model routes and host choice require measured qualification and rollback.
Owner: Carlos D. Escobar-Valbuena
Updated 2026-12-28 UTC

---

## Objective

Give one person a computer that keeps working on their behalf, accepts corrections and can explain what happened. Our earlier tests could demonstrate many individual mechanisms without showing that an owner could finish an unfamiliar task. The first proof is now a direct answer followed by a real editable deliverable that survives correction and restart.

Start with tools off and an authenticated question. Then give Mirla two unfamiliar files, change one instruction while it works and open the revised result after restart. Later, assign an ongoing responsibility and verify both useful action without a prompt and silence when nothing needs attention. Inspection, pause and withdrawal must still work if the model is down.

## Specification Index

The register names decisions (D), local work (L), proactive responsibilities (P), channels (C), evaluation (E), teams (T), optional visual experience (W) and release review (R). In the requirements tables, PA identifies product obligations, A acceptance cases, SC shared-context checks and G release gates. C and W cases use unpadded numbers, distinct from work units such as C01 and W01.

Start here for product intent. Acceptance owns the release matrix. Contracts define observable invariants. Execution orders the work. A conflict blocks the affected claim until reconciled.

| Document | Role | What lives there |
|---|---|---|
| **[SPEC.md](SPEC.md)** *(this file)* | Canonical entrypoint & product contract | Objective, context, first principles, full `PA-01`–`PA-33` requirement map, non-goals, vertical slices, alternatives, drawbacks, high-level acceptance gates, and open questions |
| **[ARCHITECTURE.md](ARCHITECTURE.md)** | System & runtime specification | Turborepo + Vercel Eve (reference `1.27.0`) (`Node >=24`) layout, dedicated single-user topology, PostgreSQL + Drizzle + Better Auth contracts, pre-flight budget middleware, turn-buffer `forget` scrubbing, zero-token schedules, conditional WhatsApp channel, and persistent teams (`PA-24`–`PA-28`, `SC1`–`SC6`) |
| **[SECURITY.md](SECURITY.md)** | Trust boundaries, broker & audit | Eve App-Runtime vs. Sandbox model, seven proposed controls, the 7 broker & telemetry contracts (`destination.ts`, `response-filter.ts`, `mcp-oauth.ts`, PostgreSQL atomic intent/settlement & budget holds, `credential-exits` manifest), per-channel trust ledger, 2-step `__Host-` handoff, guest `"Never shared"` override, rejected patterns, and future payment/browser guardrails |
| **[DESIGN.md](DESIGN.md)** | Product experience & living world | Mirla brand identity & token system (`Newsreader`, `Geist`, colors/spacing/radii), first encounter, adaptive personality & taste, grounded event-driven presence (`PA-31`), inline editable drafts & consent cards, and Living World / Inspectable Computer contracts (`PA-29`–`PA-33`) |
| **[ACCEPTANCE.md](ACCEPTANCE.md)** | Verification & release gates | Proposed Correct and Checkable controls at D03, target Slice 1–4 release gates, live owner dogfood gates, slice-aligned `A1`–`A48` acceptance matrix, `C1`–`C3`, `W1`–`W13`, `SIGKILL` fault injection, exact one-sided autonomy bounds, and `PA-23` / `SC6` evaluation rules |
| **[CONTRACTS.md](CONTRACTS.md)** | Engineering contracts | Admission, approval, crash cuts, forget, sync, initiative, host drills and evidence |
| **[EXECUTION.md](EXECUTION.md)** | [Linear plan](https://linear.app/broomva/project/mirla-v1-dedicated-personal-agent-on-eve-6417600fac6f) | Outcome owners, prerequisites, rejection probes, recovery and coverage |
| **[mirla.arch.yaml](mirla.arch.yaml)** | Target Tekton model | Typed paths and constraints checked by [spec CI](scripts/check_spec.py). Graph checks cannot prove deployed behavior. |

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

## Context & Lineage

The [previous design at 4f25624](https://github.com/broomva/mirla/tree/4f25624/docs/specs) and the v0.8 design draft supply obligations and negative controls. The old evaluation tree contained roughly 86k physical lines. Its size says nothing about how often real users succeeded. Prior runtime trials, scripted decisions, local destination receipts and real-model experiments retain their original scope. No previous pass transfers automatically.

- Eve 1.27.0 is the reference inspected for this design. The [registry record](https://registry.npmjs.org/eve) dates it to 2026-12-23 23:11:20.293 UTC. On 2026-12-28 UTC, Bun 1.4.2 selected the exact pin in a dry run with a 604800-second minimum age, before the seven-day cutoff at 2026-12-30 23:11:20.293 UTC. Selection alone cannot demonstrate eligibility. Repeat the [independent lock audit](CONTRACTS.md#qualification) before installation. D04 must prove the selected release and its effective configuration. Native support alone establishes no authorization, cost bound or recovery guarantee.
- Observations of two other products (Instinct and Pickle) motivate continuity, editable drafts and inspectable records. A client capture cannot prove backend behavior. Validate these ideas independently on Mirla.
- Every Kapso-specific example in this set is conditional on the channel decision (C01). Kapso is a candidate adapter for one authorized remote channel. Confirm account and sender restrictions, recipient authority, webhook authenticity, delivery status and recovery before qualification.
- **Mirla `v0.8` Living World & Inspectable Computer (`PA-29`–`PA-33`):** Event-grounded presence, reversible dreaming with direct-correction precedence, task-composed previews with zero execution on open, and a distinctive hand-painted world that never gates direct chat or plain-view accessibility.

Earlier operational work (BRO-4598–4602) informs L19 inspection, L10 recovery, P03 silence, P01 and P02 wake recovery, C02 cross-device catch-up, W01 optional visualization and L20 deployment boundaries. Earlier broker work (BRO-4603–4608) informs P05–P07 and L08. Requalify these behaviors in the new stack. Preserve the [earlier shared context design](https://github.com/broomva/mirla/blob/4f25624c/docs/specs/personal-agent.md) and [living world draft](https://github.com/broomva/mirla/blob/4f25624c/docs/specs/personal-agent-v0.8-draft.md) as historical evidence.

## First Principles

1. **Give the model an outcome, general capabilities, and faithful feedback (`PA-13`).** Let the model discover the method. A new user goal must normally require **no change to the agent loop**. Never build scenario-specific state machines (`travel-planner`, `pickup-notice`, etc.) inside the core runtime.
2. **Vercel Eve owns the harness; Mirla owns the governance boundary.** Never duplicate Eve's model loop, streaming, compaction, workflow pause/resume, or channel transport. Focus Mirla code on what Eve does not provide: broker custody, destination/MCP pinning, response-echo withholding, pre-flight atomic intent + hard budget holds, principal isolation, silence gating, and private owner auditing.
3. **One record of work.** Equal effective grants give the same facts and allowed outcomes. A remote channel can expose less, require step-up or offer a safe handoff. A link never grants the owner's session.
4. **One governed deployment per owner.** Inventory all workers, queues, data stores and processors. Separate principals, grants and credentials even within the deployment.
5. **Autonomy with evidence.** Reversible work can proceed in parallel behind explicit interfaces. Qualify a real outcome on the integrated revision. Constrain failures with tests that also detect their deliberate reintroduction.

## Goals

1. **Idiomatically leverage Vercel Eve (reference `1.27.0`) inside a Turborepo monorepo** (`apps/agent` + `packages/{db,auth,broker,memory,audit}`, Node `>=24`, Bun package manager, Biome, `turbo.json`).
2. **Wire PostgreSQL (Drizzle ORM + `postgres.js`) and Better Auth from the first authenticated path** so local development and dedicated single-user deployments share identical persistence, transaction, and fail-closed session auth semantics (`eveChannel({ auth: [betterAuthSession()] })`).
3. Prove the first authenticated answer before broadening access. Then verify useful work on unfamiliar inputs and a separately authorized private pilot.
4. Exercise all seven proposed safeguards in [SECURITY.md](SECURITY.md), including defaults outside application code.
5. Track 33 PA requirements, 53 A rows covering 48 base cases, six SC obligations, three C cases, 13 W cases and six G gates. Index coverage, behavioral equivalence and observed success are distinct.

## Complete Product Contract (`PA-01`–`PA-33`)

These summaries locate requirements. Read the detailed conditions in [ACCEPTANCE.md](ACCEPTANCE.md) and [CONTRACTS.md](CONTRACTS.md) before implementation. Restore adverse conditions when moving an old case, or explicitly record any exclusion.

### Core Personal Agent (`PA-01`–`PA-23`)

| ID | User Outcome | Core Requirement Summary | Primary Owner (Eve vs. Mirla) | Target Slice |
|---|---|---|---|---|
| **PA-01** | One primary agent across sessions & verified channels | Durable personal identity, Better Auth sessions, channel trust ledger, role-aware access, separate execution identity for delegated work | `packages/auth` + `eveChannel()` | Slice 1 (HTTP/TUI) · Slice 3 (authorized WhatsApp adapter) |
| **PA-02** | Control over initiative | Personal defaults, narrower per-goal grants, explicit constraints, visibility, instant zero-inference pause, revocation | `packages/auth` + Eve HITL approvals | Slice 1 |
| **PA-03** | A working directory to return to | Persistent versioned files, imports, restore, search, deliberate sharing, export; workspace survives sandbox loss | `agent/sandbox/` + `packages/db` | Slice 1 (core) · Slice 3 (sharing) |
| **PA-04** | A computer for unfamiliar problems | Isolated Bash & code execution (`Vercel Sandbox` / Docker), bounded resources, no inherited host secrets, brokered external access | Eve Sandbox + `packages/broker` | Slice 1 |
| **PA-05** | Useful, inspectable deliverables | Editable reports, spreadsheets, code, scripts with provenance, reproducible steps, immutable revisions, and delivery controls | Eve tools + `packages/db` + `packages/audit` | Slice 1 |
| **PA-06** | Inspectable, correctable memory | Distinct working context, private long-term memory, shared knowledge, decisions, preferences, correction history, immediate access denial and verified cleanup (including turn-buffer scrub) | Eve `defineMemoryProvider` + `packages/memory` | Slice 1 |
| **PA-07** | Improves with experience | Reflection/dreaming, grounded behavioral learning, versioned skills with held-out tests & rollback; separate shared procedures from private adoption | `agent/skills/` + `@eve/self-improvement` + `packages/memory` | Slice 2 |
| **PA-08** | Work continues without repeated prompting | Durable goals/mandates, checkpoints, retries, independent time/event resumption, shared eligibility checks | Eve Workflow SDK + `defineState` + `packages/db` | Slice 1 (turns) · Slice 2 (mandates) |
| **PA-09** | Self-managed follow-ups | Single checks, watches, recurring routines, behavior-derived proposals, timezone-aware timing, stop conditions, per-adopter control | Eve `agent/schedules/` + `packages/db` | Slice 2 |
| **PA-10** | Fewer, more useful interruptions | Separate wake, work, and notify decisions; quiet hours, batching, backoff, topic-decline suppression, zero unsolicited noise | Pre-inference schedule check + `notify_owner` gate | Slice 2 |
| **PA-11** | Controllable operating cost | Hard person & workspace budgets across interactive, autonomous, reflection, tool, and compute work; durable per-attempt admission & unknown holds | `packages/broker` + `LanguageModelMiddleware` + `packages/db` | Slice 1 |
| **PA-12** | Auditable assistant | Tamper-evident decision receipts, private read-only owner-audit export, operator trace separation, visible failure/uncertainty states | Committed receipts + `packages/audit` | Slice 1 |
| **PA-13** | Solves unscripted problems | One general Eve model–tool loop, user steering, discoverable skills/connections, outcome-based verification | Eve `defineAgent` (`defaultTools: false` + allowlist) | Slice 1 |
| **PA-14** | Right context across turns, restarts & models | Scoped retrieval, incremental deltas, loss-aware compaction, revocable recall with clean session rotation, versioned caches invalidated on edit/revocation/erasure | Eve context control + `packages/memory` | Slice 1 |
| **PA-15** | Adaptable personal computer & broker | Reproducible environments, broker-custodied credentials, pinned destinations, staged response-echo withholding, clean teardown | Eve Sandbox + `packages/broker` | Slice 1 (sandbox/intent) · Slice 2 (egress/echo) |
| **PA-16** | Coherent progress across channels & concurrent work | Live steering priority, cancellation, fenced leases, conflict preservation, crash recovery from uncertain effects, responsive chat | Eve Workflow + `packages/broker` + `packages/db` | Slice 1 (core) · Slice 2 (leases) |
| **PA-17** | Timely work without task or charge storms | Authenticated event dedup, per-resource ordering, coalescing, self-effect tagging, bounded fan-out, **zero-token 24h idle**, client-side `skip_*` epoch sync | `packages/db` + Eve schedules/hooks | Slice 2 (coalescing/idle) · Slice 3+ (`skip_*` sync) |
| **PA-18** | Unified control across channels | Inspect, steer, correct, revoke, export, and audit the exact same PG state across TUI, HTTP/Web, and WhatsApp; cross-device draft conflict preservation | `packages/auth` + `packages/audit` + `agent/channels/` | Slice 1 (Eve) · Slice 3 (authorized WhatsApp adapter & sync) |
| **PA-19** | Domain & model upgrade continuity | Portable PG state independent of provider continuation tokens, removable plugins/connections, comparative upgrade checks & rollback | `packages/db` + authorized model route + Eve `set model` | Slice 2 |
| **PA-20** | Provider portability & remote MCP custody | Discoverable MCP tools/resources, OAuth 2.1 + PKCE `S256` inside broker, scoped HTTP operations, authenticated domain events | `packages/broker` (`mcp-oauth.ts`, `destination.ts`) + `agent/connections/` | Slice 2 |
| **PA-21** | Responsibility across interruptions | Multi-day mandates surviving restarts, independent clocks, portable checkpoints, verified progress | Eve Workflow + `packages/db` | Slice 2 |
| **PA-22** | Adaptive effort | Model-directed resource/reasoning choices with bounded renewal under shared budget ceilings | Eve model tiers + `packages/broker` | Slice 2 |
| **PA-23** | Measurable improvement across domains | Independent outcome checks, sealed transfer separate from calibration, separate quality/safety/cost dimensions (no scalar compensating regressions) | [ACCEPTANCE.md](ACCEPTANCE.md) | Slice 4 |

### Persistent Agent Teams & Shared Project Context (`PA-24`–`PA-28`, `SC1`–`SC6`)

| ID | User Outcome | Core Requirement Summary | Ownership | Target Slice |
|---|---|---|---|---|
| **PA-24** | Named persistent teammates | Person-owned roster, one primary, immutable agent IDs, reversible pause/transfer/retire (name reuse never revives old rights) | `packages/db` + `packages/auth` | Slice 4 |
| **PA-25** | Bounded agent creation | Explicit creation authority, proposal-only without grant, idempotent slot racing, concurrent limits | `packages/db` + Eve HITL | Slice 4 |
| **PA-26** | Private until explicitly shared | Isolated memory, files, skills, credentials, and sandboxes per agent (**never** use Eve child agents as an isolation boundary) | Dedicated Eve agent/sandbox boundary + `packages/auth` | Slice 4 |
| **PA-27** | Bounded delegation | Delegations share parent ceilings without multiplying authority/spend; fence obsolete peer results after user steering | `packages/broker` + `packages/db` | Slice 4 |
| **PA-28** | Coordinated contact & silence | Authenticated inter-agent envelopes, selective wakes (`SC1`–`SC6`), person-wide interruption limits honored across all agents | `packages/db` + `packages/audit` | Slice 4 |

### Living World & Inspectable Computer (`PA-29`–`PA-33`)

| ID | User Outcome | Core Requirement Summary | Ownership | Target Slice |
|---|---|---|---|---|
| **PA-29** | A world with memory | Versioned personal landscape with opaque seed, stable landmarks, direct chat in 1 action, plain-view parity, zero tokens on navigation/idle | [DESIGN.md](DESIGN.md) | Slice 4 |
| **PA-30** | Embodied agents & inhabitants | Recognizable white thrush (golden bill & orbital ring) + residents/visitors/ambient life; visual previews allocate no authority | [DESIGN.md](DESIGN.md) | Slice 4 |
| **PA-31** | Presence grounded in events | One journal-derived work state (`idle`, `running`, `awaiting_consent`, `paused`, `uncertain`, `completed`) feeds all surfaces; never infer progress from timers | Committed journal + `packages/audit` (data Slice 1; UI Slice 4) | Slice 1 (events) · Slice 4 (UI) |
| **PA-32** | Dreaming & reversible personalization | Evidence-linked suggestions with undo/dismiss/pause; direct correction takes precedence; forgetting invalidates all dependent motifs/caches | `packages/memory` + [DESIGN.md](DESIGN.md) | Slice 2 (memory) · Slice 4 (world) |
| **PA-33** | Task-composed inspectable workspace | Preview exact file/execution revisions from chat or workspace with zero execution on preview; separate sandbox approval to run; safe channel fallback | `packages/audit` + [DESIGN.md](DESIGN.md) | Slice 1 (data) · Slice 4 (UI) |

## Non-Goals

- **Conversation engine.** Use the selected harness for model turns, streaming, compaction and durable waits. Avoid a parallel engine and task-specific loops from the archived prototype.
- **Tenancy.** Serve one owner per deployment. Two-owner tests deliberately exercise isolation in a shared fixture as defense in depth. They do not qualify a shared service.
- **Interfaces.** Defer voice, dedicated email and calendar connectors, public marketplaces, rewards and streaks. A generic tool grant cannot enable a deferred connector.
- **Custody.** Exclude autonomous payments, persistent browser sessions, password vaults and second-factor custody. The [security contract](SECURITY.md) applies even to prototypes.

## Design & Delivery Slices

[Acceptance §2](ACCEPTANCE.md#2-slice-14-release-gates--live-checkpoints) defines the only release matrix. [Execution](EXECUTION.md) lists independent prerequisites. A task starting does not enable its capability.

1. **S1 · Get useful work back.** Ask an unseen question using invented input and real inference (L09). Correct, recover and edit unfamiliar work, then try an unrelated task (L15). Verify memory, cost limits, isolated compute, inspection and recovery on a dedicated, consented pilot (L21).
2. **S2 · Give it an ongoing responsibility.** Verify independent activation, useful private progress, justified interruption and observed silence, including withdrawal, provider loss and elapsed time (P11).
3. **S3 · Continue on another device.** Qualify one authorized channel against the same records with fewer privileges (C05). Hold guest access for separate authorization (C06).
4. **S4 · Test transfer and teamwork.** Judge generalization and team value separately (E05, T05). Keep the optional experience held until owner release (W01–W03). Audit enabled scope and list exclusions (R01).

## Alternatives Considered

### Alternative 1 · Direct AI SDK with Temporal instead of Eve

Direct SDK turns and a durable workflow engine give us explicit control over retries and model admission. We would own stream reconnection, compaction, tools, approval handoff and worker compatibility. Eve is the first candidate because we can reuse its session lifecycle, turn machinery and resumable steps even when built-in tools, exports and automatic responses are disabled. D04 must show the exact hooks can fence every paid call, stop before release and restore a wait. If that requires patching the loop or leaves an unobservable call, stop that profile and compare both engines on the same interrupt and loss test before building more features.

### Alternative 2 · Separate Node broker from the start

A second Node process with separate credentials reduces the impact of an application compromise. It adds authenticated IPC, process supervision and another failure point between admission and signing. Allow one trusted app for the invented-input demonstration only, with an explicitly bounded model route and no untrusted in-process extensions. Keep the grant, reservation and outbox transaction together. Before private use isolate signing and dispatch capability from the app. Rehearse process loss on both sides and rotate keys. A TypeScript boundary alone cannot protect a credential.

### Alternative 3 · Hosted identity and embedded storage

A hosted OIDC proxy reduces local session handling but introduces another identity processor and an origin that must reject forged forwarding headers. Start with Better Auth to bind browser and terminal sessions to a locally revocable owner. Preserve a stable internal owner ID and unique issuer and subject. Never migrate by email alone. Rebind with proof, revoke old sessions and check archived grants. SQLite would simplify setup but skip the production locking and restore path. Use PostgreSQL locally. Drizzle keeps migrations reviewable, with explicit transaction SQL for locks. Compare schema and data after a clean restore before switching ORM.

### Alternative 4 · Managed durable execution

Start with PostgreSQL World for inspectable local recovery. Managed Workflow could reduce operational work but changes retention, placement and routing of old runs. Measure both at L20. Keep business progress and operation identity outside engine history. Do not assume histories can move between engines. Drain pinned old workers or reconstruct from verified checkpoints with effects disabled. Reject migration if any unresolved operation loses identity.

### Alternative 5 · Direct channel integration

Direct Meta Cloud API can remove an intermediary. Kapso may simplify onboarding but adds a processor with visibility into messages and metadata. C01 compares sender ownership, retention, data export and deletion, cost, receipt lookup and exit on matched trial accounts under separate authorization. Prefer direct transport when equally viable. If neither qualifies, retain the local channel only. Changing vendor requires re-binding the sender, draining pending receipts and requalifying the channel. No automatic failover.

### Alternative 6 · Pooled service

Pooling may lower idle cost. It also shares failure domains and requires cross-owner isolation in queues, caches, model context and storage. Test these boundaries even on dedicated instances. Revisit pooling only after measuring dedicated economics and qualifying the additional controls independently.

## Drawbacks & Risks

- **Local Postgres prerequisite:** Mirla’s local profile requires a running local PostgreSQL instance (mitigated via a single `docker compose up -d` / disposable local Postgres script and automatic Drizzle migrations).
- **Upstream `eve` cadence:** `eve` moves rapidly (`1.10` → `1.27`, Nitro RC); mitigated by pinning exact `eve` versions in `apps/agent/package.json` and gating upgrades on `eve info --json`, `eve build`, and live smoke tests.
- **Per-user dedicated deployment baseline cost:** One runtime + dedicated data and Workflow services per user have a higher fixed floor than multi-tenant pooling; Slices 1–2 explicitly measure real per-user cost and provisioning time before deciding if/when multi-tenancy is warranted.
- **Compromise and custody.** The narrow L09 route shares process risk. Isolating keys later requires a real protocol and a second recovery exercise. External witnessing can detect a changed prefix but cannot establish the truth of an event before submission.

## Acceptance Criteria

Use [ACCEPTANCE.md](ACCEPTANCE.md) for G1–G6, A, C and W cases, [ARCHITECTURE.md](ARCHITECTURE.md) for SC1–SC6 and [the receipt contract](CONTRACTS.md#receipt) for each claim. A build, a replay and a live owner outcome each require their own evidence.

The first repository check is `python3 -B scripts/check_spec.py` followed by `python3 -B scripts/test_spec.py` with PyYAML 6.0.3 from the root of a clean checkout. Both must exit 0. Cover 114/114 indexed obligations. Report measured performance separately. No application source is admissible until D03 replaces the tracked-file allowlist with reviewed source checks. This tests document structure, declared paths and selected mutations only.

## Open Questions

Next step for each decision is a recorded probe with the accountable role in the delivery register. L20 measures hosts, D04 and L05 qualify the route, and C06 records guest exclusions until authorization.

1. **Host.** Start with local Node, isolated PostgreSQL and offline Docker. Compare self-hosted PostgreSQL World and a managed candidate on matched authorized work per [host qualification](CONTRACTS.md#host). Release only the tested profile.
2. **Model.** Choose one explicitly authorized route and billing project. Confirm exact model availability, pricing, data handling, retry bounds, remaining allocation and stop limit. A direct Anthropic API run qualifies only that path. Gateway billing and subscription access require separate proof. No implicit fallback, reused session tokens or paid calls from CI.
3. **Expansion.** Guest access, personal data, external contact, deployment and product UI each need their own applicable authorization. Keep unqualified paths closed. Record the actor, scope, evidence and revocation route.
