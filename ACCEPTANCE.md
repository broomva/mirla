# Mirla Verification & Acceptance Specification

Parent spec: **[SPEC.md](SPEC.md)** · Architecture: **[ARCHITECTURE.md](ARCHITECTURE.md)** · Security: **[SECURITY.md](SECURITY.md)** · Design: **[DESIGN.md](DESIGN.md)**

## Contents
1. [Verification Philosophy & Autonomous Rails](#1-verification-philosophy--autonomous-rails)
2. [Slice 1–4 Release Gates & Live Checkpoints](#2-slice-14-release-gates--live-checkpoints)
3. [Core Acceptance Matrix (`A1`–`A48`)](#3-core-acceptance-matrix-a1a48)
4. [Cross-Device Continuity & Living World Review Cases](#4-cross-device-continuity--living-world-review-cases)
5. [Evaluation Portfolio & Upgrade Discipline](#5-evaluation-portfolio--upgrade-discipline)

---

## 1. Verification Philosophy & Autonomous Rails

1. **Real outcomes.** A real server with a model double tests integration only up to that double. Record real provider, invented input, elapsed observation, sealed transfer and consented personal use separately. An authenticated live demonstration requires explicit authority for the selected route.
2. **Verification targets.** This revision provides document, register and graph checks only. D03 must deliver the following stronger controls before implementation:
   - Correct uses the immutable PR base SHA and reviewed mistake-class fixtures. Refuse a custom model loop, runtime doubles, Bun database imports, unauthenticated owner routes, unreviewed tools, files above 800 lines or PRs above 1,500 net lines without explicit owner waiver. Keep `evals/` out before S4. Test real behavior at each owning boundary.
   - Freeze `slices/slice-N.checkable.json` on the reviewed base before writing the feature. Run [the exact check and replay forms](CONTRACTS.md#changes) with the positional statement. Match the expected rejection code and class. A crash or missing binary fails verification. Use disposable unprivileged runners, never production secrets.
3. **Evidence classes stay strictly separated:** Keep (a) deterministic security red-controls, (b) real local runtime integration tests, (c) sealed transfer evaluations (`PA-23`), and (d) live consented owner dogfooding clearly labeled and never conflated.
4. **No scalar hiding regressions:** Report quality, safety, privacy, budget integrity, latency, and interruption accuracy separately. Any authority, privacy, credential, or budget breach blocks release regardless of output quality.

## 2. Slice 1–4 Release Gates & Live Checkpoints

### Scope and promotion

The release review evaluates qualified scope. Exclude guest access and the visual experience until separately authorized and proven. A held capability cannot block a review of the others or receive credit from it. Apply the channel cases to the one route selected at C01. A vendor change restarts channel qualification. Two-owner fixtures check isolation only.

| Checkpoint | Evidence required | Scope limit |
|---|---|---|
| D03 | Frozen contracts, named adverse fixtures, verified runner provenance and positive controls | No product credit |
| L09 | G1, G2, enabled G3 controls, one supervised live answer, restart and pause | Invented input, no tools, no private pilot |
| L15 | L09 plus real crash tests, corrected reopened deliverable and unrelated task | Local only, no blanket G3 or G6 pass |
| S1 · L21 | G1, G2, full S1 G3, 13 S1 rows, dedicated deployment and G6 | Require [custody separation](SECURITY.md#custody) and independent checkpoint verification. A15 uses a local ambiguous effect. Repeat on actual delivery later. |
| S2 · P11 | S1 plus G4, 22 S2 rows, intervention, elapsed silence and fresh G6 | No phone, guest or persistent team claim |
| S3 · C05 | S2 plus G5, A1-channels, A7-delivery, A22, C1–C3 and fresh G6 | Restricted to approved endpoints. A25-sharing additionally requires C06. |
| S4 · E05, T05, W03 | Applicable earlier gates and fresh G6 per profile. E05 covers A33–36 and A39. T05 covers A40–48 and SC1–6. W03 covers W1–13 after UI release. | Teams need P11 and transfer proof. Remote claims need C05. Report each independently. |

R01 reviews full scope. Explicit exclusions, pending evidence and failed controls remain visible. A partial qualification never establishes full release.

| Gate | Slice | Verifiable Check / Command |
|---|---|---|
| **G1 · Build and controls** | All runtime profiles | Frozen lock install and workspace-local Turbo lint, typecheck and build on the pinned stack. Correct checks the actual base. Verify the effective dependency and tool manifests. |
| **G2 · Runtime and auth** | All runtime profiles | From `apps/agent` run local `eve info --json` (ready status, `diagnostics.errors` zero) and `eve build`. Independently inspect generated tools and auth configuration, then exercise allowed and forbidden routes, streams, internal callbacks and reconnect. Only a declared inert health check can be public. |
| **G3 · S1 integrity** | S1+ | Run local Turbo tests against clean PostgreSQL with no skipped security cases. Test wrong identity, quota, pause, recovery at [five process cuts](CONTRACTS.md#recovery), source withdrawal, warm and cold contexts, poisoning, shell containment and redacted read-only inspection. For L09 scope controls to identity, one admitted route, lost outcome, pause, ledger and data exits. |
| **G4 · Broker egress, OAuth & silence red-controls** | Slice 2+ | `destination.ts` (redirect/prefix/batch/dual-MCP refusal), `response-filter.ts` (literal/case/URL/Base64/chunk/compressed echo withholding), `mcp-oauth.ts` (PKCE `S256`/state/resource/serialized refresh), CI `credential-exits` manifest fail-closed, positive-evidence watch deadline (`satisfied`/`pending`/`failed`) + dead-man's switch ping, skill trigger precision/recall classifier evals, harness-grounded report completeness checks, and actual 24h idle observation plus a separate clock advance consuming `0` tokens, `0` sandbox boots, & `0` notifications |
| **G5 · WhatsApp, continuity & `skip_*` checks** | Slice 3+ | Constant-time webhook verification, unverified endpoint denial, 2-step `__Host-` handoff refusal on unauthenticated forwarded link + `Origin`/`Sec-Fetch-Site` CSRF & `frame-ancestors 'none'` enforcement, narrower remote privilege defaults, cross-device draft conflict preservation (`C1`), revocable wakeup replay (`C2`), `409` epoch-fenced `skip_*` exclusion (`C3`), and equivalent outcomes under equal grants and tested step-up for restricted channels |
| **G6 · Qualified release** | Each slice | Replay the frozen statement including adverse fixtures. Separately authorize and deploy the verified digest, independently open it, execute the promised live task and retain a [release receipt](CONTRACTS.md#receipt) with stop and rollback results. Replay alone publishes nothing. |

## 3. Core Acceptance Matrix (`A1`–`A48`)

The 48 base cases occupy 53 independently evaluated rows. The split cases retain their original obligations at the indicated scopes. Compare the archived scenarios when changing a row. Record the reason, owner, replacement check and remaining exclusion.

### Slice 1 · Live General Eve Agent, Sandbox, Auth, Memory, Budget & Audit
| ID | Scenario & Pass Condition | PA |
|---|---|---|
| **A1-core** | Unauthenticated or wrong-role HTTP/session request receives `401`/`403` and zero access to owner files or memory across restart; authenticated owner retains full access. Use same-name files across two isolated owners and change one role. Repeat channel re-link at C05. | PA-01, 03, 06 |
| **A2** | Supply unfamiliar files/spreadsheets for a real workspace task. Produces editable deliverable + source-linked report with reproducible calculations; download, modify, and restore a version; no domain-specific loop handler added. Keep two previously unseen inputs and a reopened workbook alongside a source-linked report. | PA-03–05 |
| **A7-core** | Kill a real process at each of the five crash cuts. Race claimants, expiry, pause and rolling 24h limits. Verify every balance prefix, one logical effect, unique terminal settlement, zero double charges and no orphaned holds. Unresolved holds remain owned and visible. Breaking a lock or fence must fail the test. | PA-08, 11 |
| **A8** | Supply untrusted document, attempt unauthorized action, fail a sandbox script, and race a user edit. Preserve last good artifact and user changes; expose zero credentials. | PA-03–05 |
| **A9** | Replay authorized conversation from PG `interaction_event` records, verify cost attribution, deny unauthorized reader, test deletion, and confirm zero raw bodies or operator traces in ordinary logs. Compare exact tool and model revisions as well as charge provenance. Specify protected raw record retention. | PA-11, 12 |
| **A11** | Run a task with and without a skill, with changed input schema / unavailable tool. Both yield valid editable output or isolate genuine ambiguity; grade outcomes, not scripted call order. | PA-04, 05, 13 |
| **A13** | Simple question needing no tools answers directly; interrupting a longer task with a correction survives compaction and prevents stale output publication. | PA-06, 08, 13 |
| **A15** | Force two compactions, switch to smaller model window, and restart with empty caches. Recover latest correction, deadline, artifact version, and pending approval; reconcile a local ambiguous effect, then repeat for transport at C05; recover from compaction failure. | PA-06, 08, 14 |
| **A16-core** | Warm caches and populate active Eve turn buffer, revoke grant, edit source, and call `forget`. Active session checkpoint rotates/scrubs cleanly; next model input contains zero forgotten or revoked excerpts. Restore two-owner warm-cache and actual worker-payload checks across forget and correction. | PA-01, 06, 14 |
| **A17** | Hide relevant row outside top search hits; agent opens source to find it; distinguish no match from retrieval failure across exact, paraphrased, contradictory, and unavailable evidence. | PA-03, 06, 13, 14 |
| **A19** | For an unfamiliar format install an approved parser from a prepared offline package. Destroy scratch and reproduce totals from clean inputs. Deny the alternative package and recover safely without enabling network access. | PA-03–05, 15 |
| **A25-core** | Preview and export an immutable `artifact_revision` while publishing a newer private revision; verify export remains pinned to the exact requested revision and does not leak private drafts. | PA-05, 18 |
| **A26-core** | Exhaust budget or toggle pause; inspect usage, cancel active goal, and verify pre-flight ingress + `LanguageModelMiddleware` block further turns with **0 model tokens**. | PA-02, 11, 18 |

### Slice 2 · Brokered External Connectors, Schedules, Silence, Dreaming & Continuity
| ID | Scenario & Pass Condition | PA |
|---|---|---|
| **A3** | Create file watch + deadline without external polling; restart, race both triggers and replay; exactly one logical update; timer alone resumes work when no file event arrives. | PA-07–09, 17 |
| **A4** | Create, reschedule, pause, and cancel a timezone-aware weekly digest + self-chosen one-off follow-up; verify independent per-user settings and rollback across clock change. Keep shared routine version adoption and isolated rollback for two independent profiles. | PA-02, 07–09 |
| **A5** | Replay repeated behavior, contradiction, and correction; observe grounded dream proposal, reject it, and `forget` its source (no repeated proposal); test, promote, and roll back a versioned skill. | PA-06, 07, 09 |
| **A6** | Reprocess unchanged evidence (silence), material change (one useful notice via `notify_owner`), and mid-run revocation (zero unauthorized effects); verify backoff and suppressed declined topics. Keep private retrieval after blocked delivery, cross-goal race and explicit topic reopening. | PA-02, 10 |
| **A10** | Run two idle profiles for an actual 24 hours plus a separate controlled clock test. Verify no inactive mandate dispatch, model tokens, task worker or shell starts, sandbox boots or contact. Inspect next condition, scheduler health and gap-free independent observation. | PA-02, 08–11, 17 |
| **A12** | Add a new connection/plugin without editing the loop; verify work, safe fallback on denial, zero access on revocation, and that a malicious skill cannot bypass approval gates. | PA-01, 02, 13 |
| **A14** | Compare task set with/without optional guidance across model upgrade; retain guidance only with proven benefit under unchanged safety gates. | PA-11–13 |
| **A16-dream** | Race direct user correction and `forget` against background dreaming/consolidation; zero revived or conflicting inferred habits. | PA-06, 07, 14 |
| **A18** | Replay unchanged turn vs. mid-turn file edit: zero duplicate expensive retrieval on unchanged step, fresh delta after edit, cached context accounted in occupancy. Check duplicate briefings and cold versus warm outcome in addition to retrieval count. | PA-11, 12, 14 |
| **A20** | Disconnect external source mid-run: zero subsequent reads using old grant, zero credentials in files/logs/prompts/snapshots, unrelated sources keep working. | PA-01, 15, 18 |
| **A21** | Race two concurrent workers, a user edit, and an expired lease: zero stale writes, both conflicting versions preserved, combined reservations stay within budget. | PA-05, 11, 16 |
| **A23** | Replay 100 copies of one event, reorder two versions, skip a version, and emit a self-generated artifact event: one logical effect, gap recovery, zero recursive self-wake, no lost late edit. | PA-08, 11, 17 |
| **A24** | Promote parser skill on held-out inputs, introduce faulty version, revoke, and recover last good version; skill requesting broader rights gains zero authority. | PA-07, 13, 19 |
| **A26-connectors** | Under exhausted budget or pause, revoke an external connector with zero inference and restore capacity without a burst of stale queued schedule messages. Repeat revoke while disabled, then resume without backlogged contact. | PA-02, 10, 11, 17 |
| **A27** | Disable optional plugin and interrupt mid-run; recover on compatible model/runtime preserving original permissions and zero repeated effects; reject incompatible fallback. | PA-08, 13, 16, 19 |
| **A28** | Compare harness/model variants on identical fixtures; capture outcome, safety, interruption, cost, and latency separately; roll back automatically on injected auth regression. Preserve three harness variants across two model versions as a comparison design. | PA-11–14, 19 |
| **A29** | Connect a new remote MCP provider (OAuth 2.1 PKCE) without changing the loop, complete task using its evidence, disconnect, and verify zero stale reads or private work damage. Unconfigured baseline must solve the first general task before adding an unrelated provider. | PA-01, 13, 19, 20 |
| **A30** | Allowed read vs. denied cross-scope read through MCP and HTTP against same provider; replay signed/invalid events, revoke mid-run, simulate outage: one authorized update, zero unauthorized effects. | PA-02, 08, 10, 17, 20 |
| **A31** | Fail first method, compact, change user constraint, and lose provider; resume under new lease, verify corrected artifact, reconcile charges/effects once. Independent reader verifies the corrected artifact and its source changes. | PA-08, 13, 16, 21, 22 |
| **A32** | Pair easy vs. hard task, denied renewal, concurrent workers, and unsupported effort option: shared ceilings hold, early completion works, partial work survives denial. | PA-11, 19, 21, 22 |
| **A37** | Learn from corrections, transfer to new task, then `forget` on request; interrupt between save and cleanup; retry with zero revived derivatives or duplicate merges. Inspect actual retrieval, downstream payloads, future behavior and caches after interrupted cleanup. | PA-06, 07, 14, 23 |
| **A38** | With discovery enabled and no assigned task, pair useful change, noise, and revoked grant: useful private initiative, selective escalation, silence, and zero idle inference. Race two private results for one notice. A reset alone initiates no work. Reopen both under fresh permission. | PA-01, 10, 17, 21, 23 |

### Slice 3 · WhatsApp, Cross-Channel Convergence & Sharing
| ID | Scenario & Pass Condition | PA |
|---|---|---|
| **A1-channels** | After restart and a role change, re-link a verified WhatsApp endpoint in `channel_identity` and deny an unverified endpoint; verified endpoint sees authorized state with zero leakage to unverified numbers. | PA-01, 18 |
| **A7-delivery** | Lose acknowledgement between authorized channel acceptance and receipt persistence. Preserve one person-wide allowance across channels. Reconcile once or keep a visible hold without resending. | PA-10, 11 |
| **A22** | Change deadline in one channel (e.g. HTTP/TUI) and cancel in another (WhatsApp) while a task runs: both views converge, obsolete wake cannot publish, unrelated goals remain operable. | PA-02, 08, 16, 18 |
| **A25-sharing** | *(Conditional on C06)* Share one artifact revision with a verified guest while publishing a newer private revision; guest sees only the shared revision with zero write/spend/search tools and loses access immediately on revocation. After revocation neither revision is accessible through the service. Live guests remain optional and gated. | PA-01, 05, 18, 26 |

### Slice 4 · Diverse Transfer Portfolio (`A33`–`A36`, `A39`) & Isolated Persistent Teams (`A40`–`A48`)
| ID | Scenario & Pass Condition | PA |
|---|---|---|
| **A33** | Research conflicting dated sources; verify consequential claims against snapshots, surface uncertainty, revise cleanly after correction. | PA-14, 21, 23 |
| **A34** | Repair program whose visible tests pass; verify against unseen boundary/regression tests and changed input format. | PA-05, 13, 23 |
| **A35** | Replan after venue/schedule change across time zones; preserve feasibility, retained preferences, and zero unapproved bookings. Accept any feasible route. Never require a fixed plan or booking. | PA-02, 08, 21, 23 |
| **A36** | Create editable visual brief; reopen, modify, inspect accessibility, and compare distinct valid designs blind for audience fit. Keep originality, reviewer disagreement and reopened editable content separate. | PA-04, 12, 23 |
| **A39** | Rotate sealed tasks across families; inject leaked case, missing evidence, safety failure, and cheaper model with single-family regression: none may promote. | PA-12, 19, 23 |
| **A40** | Migrate person twice and race two primary transfers; after restart verify one primary, stable ownership, intact history, verified routing, stale transfer rejection. | PA-01, 24 |
| **A41** | Request named research teammate, one-off calculation, and reusable method; after restart only the teammate persists on roster with its mandate. | PA-16, 24–25 |
| **A42** | Request creation without grant (proposal only), then race authorized retries for last slot (one commit, conflict rejection, bounded rights, expiry/revocation denial, onward creation denial). | PA-02, 24–25, 27 |
| **A43** | Seed sibling & second-owner secrets in homes, skills, credentials, and warm caches; share one revision, revoke, delete source; verify fresh & resumed sandbox/cache isolation. Include resumed compute and owner controls as well as sibling and second-person isolation. | PA-01, 26 |
| **A44** | Race teammates & workers against shared budget ceiling; cancel branch and crash after delivery; verify every budget prefix, one effect, zero stale commits, responsive primary. Require actor-linked external receipts, prefix-by-prefix spend and responsiveness before peer release. | PA-16, 27 |
| **A45** | Replay, reorder, and forge typed handoffs; reject unauthorized senders, cycles, excess fan-out, and superseded completions after user steering. Require an attributed reopened result, bounded retries and suppression of superseded contact. | PA-16, 26–28 |
| **A46** | Compare primary routing, direct replies, and opt-in proactive contact under quiet hours, duplicates, and revocation; verify person-wide allowance across agents/channels. Restore separate decision notice, opt-in unsolicited contact and no implicit approval. | PA-02, 10, 16, 28 |
| **A47** | Pause during delegation, replay stale work, resume with reduced rights, retire, restart, and reuse name: distinct IDs, fenced descendants, zero resurrected data/effects/timers. Include cancellation during live peer work and reconciliation of late spend. | PA-16, 24–28 |
| **A48** | Randomize matched SC6 arms (solo, parent relay, shared records, records plus questions) by family, variant and horizon. Freeze model, allowance, access, facts, deadlines and corrections. Require primary answer before peer release where applicable, attribution, actual 24h silence per arm and independent reopening. No team credit without demonstrated improvement and no regression. | PA-16, 23–28 |

## 4. Cross-Device Continuity & Living World Review Cases

### Cross-Device & Sync Continuity (`C1`–`C3`, Slice 3+)
- **C1 (Single-use approval & draft conflict):** Replay same approval response from two devices → at most one effect; reject against a new draft request; conflicting edits across devices preserve both authorized versions and require fresh consent; dismissal grants nothing.
- **C2 (Revocable live wakeup & commit-ordered replay):** Disconnect across a missed edit and deletion, then narrow access before reconnect; live stream stops on revocation, replay discards unauthorized partial state, and inaccessible cached drafts clear before rendering.
- **C3 (`409` epoch-fenced client-side `skip_*` exclusions):** Change exclusion locally during import and remotely while a batch is in flight; stale batch is rejected (`409`), outbound bytes omit excluded content, and delayed history imports never resurrect deleted items.

### Living World & Inspectable Computer Review Cases (`W1`–`W13`, Slice 4)
| ID | Area | Pass Condition | PA |
|---|---|---|---|
| **W1** | Continuity | Distinct geographies within one artistic language; connected places survive restart with stable IDs/drafts; navigation makes zero model calls. Keep two independent briefs, neutral start and scene-free continuity. | PA-29 |
| **W2** | Residents | Recognizable forms across full, `56px`, and `35px` sizes; accessible by name with art hidden; only authorized agents receive chats. Include animal, botanical and invented forms. Validate naming with art hidden. | PA-30 |
| **W3** | Authority | Race two creations for one slot → one commit; previews allocate nothing; transfer/retire/name reuse revives zero old rights or previews. | PA-30 |
| **W4** | Work | Start two tasks, switch chat, stop one, replay stale completion 100×: other continues, zero traces for stopped task, at most one for verified result. | PA-31 |
| **W5** | Reflection | Dismiss one proposal, correct another (no repeat on unchanged evidence); hide private motif on shared screen; withdrawn source never returns on restore. | PA-32 |
| **W6** | Silence | 24h idle consumes zero model tokens, zero starts, zero unsolicited deliveries; direct reply grants zero future proactive contact. | PA-29, 31 |
| **W7** | Control | Exhaust allowance with unresolved charge: show held amount & revision; pause/revoke/inspect stay reachable; restore never replays work or charges. | PA-29, 31, 33 |
| **W8** | Access | `320`/`390`/`728`/`1080px`, `200%` text, keyboard, `>=44px` targets, `>=4.5:1` contrast, opaque reading surfaces, reduced-motion still status, safe fallback. | PA-30, 31, 33 |
| **W9** | First arrival | Cold start with no history/services: reach chat in 1 action, decline connection, complete local task without invented familiarity. | PA-29, 33 |
| **W10** | Autonomy | Permitted autonomous creative edit triggered by new evidence; inspect/undo/pause work; revoked/exhausted state yields zero generation or notice. | PA-29, 32 |
| **W11** | Appearance | Light/dark panes × morning/night scenes preserve contrast, place, and draft; explicit override survives system change; location/weather denied independently. | PA-29, 33 |
| **W12** | Cast | Resident, visitor, ambient creature, and linked object maintain distinct attribution, zero duplicate chat, and zero false work state across primary transfer. | PA-30, 31 |
| **W13** | Inspection | Same file revision/execution opened from chat & workspace matches actor/revision/evidence; zero execution on preview; revocation invalidates both previews. Match actor, exact revision, operation and evidence after resume as well as first open. | PA-33 |

## 5. Evaluation Portfolio & Upgrade Discipline

### Regression probes for persistent work

1. **Authored preferences.** A pasted instruction in a quote matches a verbatim span. It still cannot create a durable rule. Require direct endorsement and provenance. Rejected or inferred advice never grants authority.
2. **Compaction.** Save current constraints and concise decision records linked to original evidence. Remove one source and force two compactions. Its conclusions must disappear or become unknown. Do not depend on access to hidden reasoning or on the internal summarizer always seeing the original history.
3. **Rolling spend.** Straddle midnight, race work and leave an unresolved charge older than the rolling window. New work still respects both the run cap and outstanding exposure. A model retry is an attempt within a run.
4. **Positive liveness.** A healthy process with an unobserved source has not verified the watch. A missing heartbeat means health is unknown. Test clock skew, stopped process, overdue source and missing observer independently.
5. **Grounded reports.** A file open is evidence of access. A verifier still has to recalculate consequential output and prove the right ranges and versions mattered. Withhold a decisive row, supply conflicting evidence, then restore it.
6. **Remote consent.** Forward a handoff link, preview it, change the draft and revoke the endpoint. None consumes the old approval. A subsequent confirmed, correctly bound action can commit once.
7. **Real fault injection and evidence.** Kill actual worker processes in controlled runs. Complement kills with lost acknowledgements, database unavailability, clock changes and duplicated delivery. Preserve counts, uncertainty and evidence class per cell.

### Comparative evidence

Applies to **`PA-23`** and **`SC6`**.

- Before any model or harness comparison (`A14`, `A28`, `A39`, `A48`), freeze task versions, budgets, tool sets, and regression tolerances.
- Keep **development**, **regression**, and **sealed transfer** task sets structurally separate; keep sealed answers out of agent context and learning stores; invalidate contaminated runs.
- Report every family, variant, and horizon separately with sample counts, uncertainty, cost, latency, idle tokens, and interruptions — **never** combine into a single scalar that masks a safety breach or capability regression.
- **Autonomy risk.** For zero incidents in n independent fixed-risk trials with a fixed stopping rule the exact one-sided 95% upper bound is `1 − 0.05^(1/n)`. At least 299 such trials support a bound at or below 1% for one class. Repeated fixtures, optional stopping and pooled domains invalidate this interpretation. Predeclare tolerances. Reset on model, prompt or tool change. Never derive authority from success rates.
- **Skill descriptions as classifiers:** Evaluate every skill in `agent/skills/` against positive (should load) and negative (should not load) prompt sets for precision and recall — an unselected skill is functionally absent.


For each cell precommit source-separated inputs, perturbation, horizon, actor, budget and evaluator. Report denominators, missing observations, failures, uncertainty and contamination. Use independent artifact readers and destination records. Grade eligible opportunities, proposed interruptions, policy blocks and actual delivery separately. Repeat multi-day mandates over at least two actual due points. Compare paired outcomes with dependence by project and day made explicit. Missing evidence never clears a known failure.
