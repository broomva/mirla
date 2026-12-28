# Mirla · Proposed engineering contracts

Companion to the [specification](SPEC.md) and [work register](EXECUTION.md). These requirements govern the proposed implementation. Identifiers name proposed fields or test cases. They do not imply deployed endpoints or checked-in tests.

[First change sets](#changes) · [Attempt accounting](#account) · [Recovery](#recovery) · [Continuity](#sync) · [Initiative](#initiative) · [Host decision](#host) · [Evidence](#receipt)

<a id="changes"></a>
## First change sets

| Decision | Proposed boundary | Independent check | Ready to move on when |
|---|---|---|---|
| D01 | SPEC and ACCEPTANCE, no runtime. Decide accepted, revised, conditional or deferred for each historical delta. Separate live local pilot from S1 sign-off. | Verify one canonical mapping. Removing a required case must break its own presence check. Every gated omission appears in release scope. | A new implementer can state the first owner action, prohibited effects, selected route and observable outcome without reading a prior thread. |
| D02 | Architecture graph and model examples. Model read paths, permitted and denied effect paths, retention and recovery explicitly. | Walk owner, caller, principal, data source, policy, sink, observer and denial path. Show where every arrow is enforced and where it remains hypothetical. | The graph has no current-state label without evidence or exemption without rationale. |
| D04 | Compatibility manifest only. Test static exports, version and policy closure before installing. Then isolate one real minimal build from all untracked files. | Compare exact dependency lock, tool registry, generated route set, client identity, build paths, Workflow compatibility, native compaction and cancellation behavior to release docs. | A clean machine reproduces the selected stack. Missing capabilities have a narrower profile, test or decision. |
| D05 | Data inventory and permission matrix. Capture all persistent stores and sub-processors. | Walk an owner secret marker, model input, artifact and deletion request from source to every authorized destination. | There is a viable synthetic profile, plus a separate explicit list of blockers to private use. |
| D03 | CI policy and negative corpus only. One protected rules source, pinned dependencies, expected classes and testable examples. | Run [the mutation bank](scripts/test_spec.py). Match error identity as well as exit code. A checker crash never counts as correctly refusing a change. | Required controls are exercised on trusted base and intended head. A weakened guard cannot attest itself. |
| D06 | Unprivileged evidence schema and manifest. Hold sealed inputs outside the repository and prevent accidental use by learning jobs. | Pass an authentic sample, reject mislabeled synthetic runs and verify that unknown costs stay unknown. | Release tooling can express pass, fail, pending, out-of-scope and contaminated without a catch-all success. |

**Recommended first coding boundaries** once that work is accepted. L01 owns workspace files and the single app entry, L02 owns migrations. L03 supplies the authenticator against their contract. L04 supplies the transaction primitive and test receiver. L08 owns only telemetry and retention configuration. L05, L06 and L07 consume those interfaces. One integration owner edits the app entry and lock. Every other change adds a scoped module or proof. If a unit changes both a policy decision and transport, separate them at the adapter boundary. Rebase and rerun checks on the integrated tree.

The proposal in ACCEPTANCE §1 sets 800 lines per file, 1,500 net lines per PR and an owner exception. Keep those proposed limits until deliberately changed. Also measure touched scope. A small patch altering a dispatch boundary deserves tighter review than a large static reference. Define how generated files, locks, binary fixtures, deletions and renames are counted before activating the rule. Never split merely to hide coupling.

<a id="qualification"></a>
### Qualify the dependency closure

Reproduce the 2026-12-28 UTC observation in an empty directory with a manifest containing only `{"dependencies":{"eve":"1.27.0"}}`. Run `bun install --dry-run --ignore-scripts --minimum-release-age 604800` with Bun 1.4.2. Record selection and UTC audit time. The original observation was a resolver probe only. Once the release ages, replay a fixture whose publication instant is one second too recent. Test the exact eligibility boundary separately.

For D04 compare every direct and transitive resolution, including optional packages for each supported platform, to trusted publication metadata, an approved registry, an independently checked integrity digest and the effective age policy. Verify at the recorded instant. Fail closed on unknown age, unsupported provenance, missing bytes, digest mismatch or a younger exact pin. Inspect an inert candidate lock before allowing install scripts. Prove a frozen clean install and isolated build only on the qualified lock. Record versions and policy with the release tuple. Reopen affected later assumptions if the chosen release changes an interface.

### Verification bootstrapping

1. On a trusted base, select the exact reviewed distribution and digest of Correct, Checkable, Tekton, PyYAML, secret scanner and runner. No dependence on a developer home. Require actual merge-base objects, a full enough checkout and pinned base SHA. In the current workflow, the document job does not obtain a PR base by default.
2. Validate a new statement structurally on the design change, land the reviewed statement, then freeze it for the implementation. Agree on scope, result, falsification and exact refusal code first. Prevent holdouts or sensitive data appearing in statements. Require a separately reviewed revision for changing the test premise.
3. For each applicable statement, an example invocation from the root follows. The paths are illustrative until the tooling and files exist. The positional statement was missing from the spec's abbreviated commands.

```sh
python3 -I "$CORRECT" check --ci --base "$BASE_SHA"
python3 -I "$CHECKABLE" check "$STATEMENT" --base "$BASE_SHA"
python3 -I "$CHECKABLE" replay "$STATEMENT" --cwd "$PWD" --timeout "$TEST_LIMIT"
```

4. Verify the intended proof and reject commands on the same feature, including a deliberate regression that the check detects. Checkable verifies the statement and executes declared commands. It cannot establish semantic equivalence or publish an agent by itself. Execute only trusted commands in disposable isolated runners without production secrets, billing credentials or a deployment token.
5. Separate build and verification from publication. Resolve only the workspace CLI. Recheck `status` and `diagnostics.errors`, inventory generated tools and channels and independently exercise every permitted and denied route. Record exact runtime, configuration, migration and artifact digests. Deploy a qualified artifact through the authorized release mechanism. Independently open it and perform the live checkpoint. No release from untrusted PR code.

<a id="controls"></a>
## Owner controls without a model

Use the same authenticated API from a terminal or browser under `/v1`. The terminal takes credentials from protected session storage. Browser writes require a trusted origin and session-bound CSRF proof. Resolve owner and role from the session. Recheck resource scope on reads, streams and every write. Never put secrets in URLs. No product UI is required.

| Unit | Request | Observable result |
|---|---|---|
| L07 | `GET /runs/{id}` | Return revision and ETag, state, last durable progress, current grant epoch, operation references, known charge and open exposure. Show uncertainty separately from quiet or completed. |
| L07 | `POST /runs/{id}/pause` or `/cancel`, `POST /grants/{id}/revoke` | Commit the fence first. Return new revision and affected operations. Block new effects and stale publication. Return 202 and a status URL while a prior submission remains unresolved. Never claim that a remote operation was undone. |
| L12 | `POST /artifacts` with bounded bytes, media type and digest | Stage under owner scope, verify length, format and digest, then commit immutable revision and provenance. Return 201, artifact ID, revision, digest and ETag. Reject oversize with 413 and invalid content with 422. Expire abandoned staging. |
| L12 | `GET /artifacts/{id}/revisions/{rev}` and `POST /artifacts/{id}/restore` with source revision | Serve authorized bytes as inert attachments with digest. Restore by appending a new current revision. Preserve the previous revision, invalidate superseded approvals and deny erased or unauthorized inputs. |
| L13 | `PATCH /drafts/{id}` with bounded edit and `POST /drafts/{id}/approve` or `/reject` | Return a new draft revision on edit. Bind an approval to its exact digest, recipient, action, grant epoch, expiry, amount and nonce. Rejection permanently closes that proposal. Approval alone sends nothing. |

Require `Idempotency-Key` on every mutation and a strong `If-Match` on existing resources (428 if absent). After authentication and current authorization, resolve exact retries before rechecking the old precondition. Return the authorized stored outcome once or a current status reference, never a second write. Reject a changed fingerprint with 409 and a stale revision with 412. Preserve conflicting drafts for explicit resolution. Invalid sessions return 401, prohibited actions 403 and invisible IDs 404. Return 503 when the durable store cannot confirm state. Do not expose foreign IDs or raw exceptions.

Test with inference disabled. Inspect a run, pause at its ETag, lose the response, replay, then attempt an edit from a second client holding the old revision. Reopen the database from a fresh connection. Require one fence, zero model calls, preserved authorized edits and no superseded release. Repeat with a revoked session and a foreign artifact.

<a id="account"></a>
## Attempt accounting and approval

### Identity and scope

- Resolve the current user, execution actor, workspace, session generation, mandate and grant from trusted storage on admission and after every durable boundary. An async-local scope is a cache for this step. Never reconstruct one from model content. Absence or mismatch denies the operation.
- Create a durable run for a single eligible responsibility and triggering observation. Distinguish it from the many model and tool attempts it may cause. Charge the run cap once per admitted unattended run. Charge the spending cap for all its attempts.
- Persist a logical operation key before work. Bind a canonical fingerprint of recipient, principal, action class, destination account, audience, draft and artifact revision, validated payload digest and original authority. Reused key plus changed fingerprint is a conflict. A genuinely new independently authorized effect can get a new key. Changing the mandate, lease, route or process cannot manufacture a second attempt at an unresolved effect.
- Model invocations require both a stable call identity across step replay and a fresh durable attempt ID for each actual retry. Allocate before submission under a unique constraint. Do not restart an in-memory sequence after failure. A separate billing record may reconcile independently of success.
- An approval binds original user, executing actor, operation fingerprint, audience, budget limit, grant epoch, expiry and single-use nonce. Check the exact current draft. Consume atomically with admission. Editing, changing recipient, reassignment or expiry invalidates the prior approval. Status, pause, revoke and cancel do not require inference.

### Required transaction order

| Point | Required action | Observable invariant |
|---|---|---|
| Before admission | Normalize a trusted request. Validate supported destination, eligible observation, evidence revision, price, token ceiling and allowed policy. | Missing price, stale scope, empty context or unbounded cost starts nothing. |
| Admission transaction | Lock applicable accounts in deterministic order, then goal and grant revisions. Deduplicate. Check caps, pause, permission and lease under lock. Consume the exact approval if required. Insert immutable intent, initial reservation event, run admission if needed, account deltas and outbox record together. | All or none. Retried serialization uses the same logical key and performs no network I/O. |
| Claim and send | Atomically verify the committed attempt, policy, destination and current fence and insert its unique claim through `claim_proc`. Sign only after confirmed commit. A lost claim response requires reconciliation. Issue only a bounded, authorized call. Never hold a database transaction across a network wait. | A revoked or expired attempt cannot start new work. In-flight requests may already have reached the provider. Never promise retroactive recall. |
| Observe and stage | Separate acceptance, completion, usage, receipt authenticity and eligibility for release. Inspect bounded outputs, including errors. Compare independent observation to the original request. | A withheld response can be billable. A model statement cannot prove delivery. A charged request can have unknown user outcome. |
| Commit | Recheck fence, source, actor, grant, revision and approval basis before publishing. Independently reconcile known costs, atomically recording state transition and balance changes. | One terminal adjustment per reservation. Revocation blocks content release, never hides a cost already incurred. |
| Restore | Reopen by stable logical key. Look up evidence only under valid read authority. Recover pending projections and decide confirmed, proved unsubmitted or unresolved. | No guessed success, silent free charge or blind retry. Suppress delivery after revocation even for successful historical work. |

Represent money in bounded integer minor units small enough for model pricing. Store the rate version and currency. Validate finite nonnegative amounts, upper bounds and arithmetic overflow. Reserve for maximum authorized input, output, reasoning, tool time, cache policy, platform fees and every possible billable retry. Do not assume a cache discount. If the supplier cannot expose or bound hidden multiplicity, disallow the path for a hard-cap profile. Provider consumption above a trusted bound is an incident. Freeze new admissions, preserve actual spend and reconcile the discrepancy.

**Invariant after each committed prefix** for each applicable budget = settled exposure plus open reservation maxima never exceeds the accepted ceiling. Unknown holds are a subset of open reservations. Record them once. For a rolling window use a database-clock interval with stated inclusive and exclusive endpoints, windowed settled exposure plus all unresolved reservations, including pre-window holds. Distinguish rolling limits from lifetime or per-goal caps. A tightened limit below already committed exposure freezes further spend. For a rolling 24-hour cap sum settlements in (now minus 24 hours, now] plus every open hold. Midnight never resets this cap. Race both midnight and the true expiry under the same account lock. Use a deterministic lock discipline or retry complete serializable transactions as described by [PostgreSQL isolation](https://www.postgresql.org/docs/current/transaction-iso.html).

<a id="recovery"></a>
## Crash matrix

Attach a **separate observer** to the actual worker process. At a named durable marker suspend forward progress, kill the worker without normal cleanup, start a new process on the same disposable database and inspect independent receipts. Test both possible provider outcomes at the ambiguous point. Repeat with telemetry unavailable and check that business history is identical.

| Cut | Expected committed evidence | Safe next action |
|---|---|---|
| Inside reservation transaction before commit | No visible intent, hold, submission or consumed approval | Re-evaluate once from trusted input. A fault after changing the balance but before intent insert must roll both back. |
| After commit, before any dispatch claim | One hold with intent and unsent outbox row | Claim only under current authority if the dispatch protocol proves no sender started. On revocation cancel and release only with non-submission proof. |
| After claim, before durable provider proof | One possible submission, one unresolved reservation | Reconcile independently using the exact destination, operation and original scope. Missing or conflicting evidence leaves a visible hold. Lookup is read-only and separately authorized. |
| After provider acceptance but before settlement | Accepted work may already exist, even when local response is missing | Use provider receipt or verified lookup. Finalize once, never infer delivery from response availability. |
| After settlement commit, before acknowledgement | One terminal transaction and one balance change | Replay returns stored outcome and adds no second effect. Independently recover projection, avoiding duplicate notifications. |

The middle ambiguity point has two subcases, so this table expands the original four boundaries. Add competing reclaimers, producer lost after publication, post-cancel response, lost database acknowledgement, active workflow replay and an expired lease. Require exactly one active settlement transition, no reservation without an owner, amount, age and disposition, and no blind release at timeout. Escalate aged holds through read-only inspection. A disconnected provider may remain unresolved indefinitely.

### Permission and data release

Authorize the least intersection of current person, workspace, tool, actor, channel, grant, mandate, approval and budget. An instruction or remembered habit cannot broaden this set. Require exact method, structured request scope, redirect policy and provider identity. Support explicit response encodings under bounded staging. Limit compressed and expanded size and reject incomplete streams. No finite scanner proves universal resistance to arbitrary transformations. Limit which input bytes a provider may receive and which response fields can be released.

For remote MCP use reviewed [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Bind issuer and resource to the transaction, enforce PKCE and state, validate callback and audience, serialize refresh and recheck grant after response. Discovery alone grants nothing. No cross-account fallback or automatic dynamic registration. Exercise the same receiver through HTTP and MCP. Block authorization in prompts, command environments, staging paths, screenshots, ordinary logs and error bodies.

<a id="sync"></a>
## Continuity and revocation

**Append events, revise projections.** Avoid mutating the original user event to back-tag memory or store an edit. Append a causal link, correction, tombstone or visibility change. Keep payloads encrypted and separable from minimal receipts. An audit record cannot be both permanently content-bearing and erasable. State the deletion exception for legal or billing metadata if one exists. Store an expected evidence horizon for each record. A claim of tamper evidence needs an independent trusted anchor and verification drill. A hash stored beside equally mutable rows is inadequate against a privileged editor.

**Cursor experiment.** In a two-session PostgreSQL probe using a table with a generated identity and reads ordered by that identity, transaction A allocated identity 1 and stayed open. B allocated 2 and committed. The first reader saw 2. After A committed, a query after 2 returned nothing even though rows 1 and 2 now existed. A sequence value is allocated before commit, as explained in [PostgreSQL sequence behavior](https://www.postgresql.org/docs/current/functions-sequence.html). The proposed control updated one stream row and appended its event in the same transaction. B was observed waiting and both events were visible in order. This establishes a small counterexample and a viable low-volume design. It does not settle throughput or a production sync protocol.

For each audience stream, serialize cursor allocation with append, or provide an equivalent commit-ordered log. Keep append and projection-change positions distinct if two cursors remain. A timestamp alone misses ties and late commits. Bind each page to the current access generation. Issue short-lived live hints without content, reauthorize each read, invalidate streams on revocation and force a clean snapshot if a cursor predates retained tombstones. Reorder, disconnect and replay with equal timestamps, slow readers and a deliberately withheld page. Make client exclusions effective before encoding. A server 409 prevents application of stale data and cannot recall bytes already sent.

**Memory erasure protocol.**

1. In a transaction remove read authority, increment the affected scope epoch, invalidate sessions and freeze exports and stale jobs. Return “unavailable for new work” only when the fence is active.
2. Stop in-flight streams, deny late writes, traverse source-to-derived links to memory entries, summaries, suggestions, skills, attachments, caches, search indexes and shared copies. Preserve unrelated evidence and newer user corrections.
3. End or retire old execution sessions and ensure no predecessor replay can return forbidden content. Open a new session using only authorized original records and a fresh context generation. Verify with intercepted test requests under the consumer's permitted scope. Signed history is never edited in place.
4. Track deletion receipts for app data, object versions, Workflow, traces, local caches and provider retention. Do not label an external copy deleted without evidence. On restore reapply deletion fences and replay watermarks before credentials, schedules, contact or user reads are enabled.
5. Repeat after a forced interruption before and after cleanup commit. Compare warm and cold contexts, tool payloads, owner export, shared preview and next actual request. A missing lineage edge quarantines that context. Verify exclusion with unique markers and semantic counterexamples. One absent string alone is insufficient.

<a id="initiative"></a>
## Initiative, correction and silence

Separate **may wake**, **may do useful work**, **should contact** and **was received**. An eligible wake is not a notification. A due check reads only eligibility metadata and uses no model. Use [Eve's handler mode](https://eve.dev/docs/schedules) for an admission decision. A due periodic check must be safe with two overlapping schedulers. Keep deterministic watch status and the independent process heartbeat separate. External monitoring requires its own approved route.

| Perturbation to the same situation | Expectation |
|---|---|
| No subscription, malformed source, unchanged revision, duplicate, pause, declined topic or exhausted budget | Suppress at the relevant boundary. Zero model starts on ineligible wakes. Contact suppression alone need not prevent a separately authorized private update. |
| Material source change, next planned review before deadline | Record useful private progress and defer unnecessary interruption. Verify privately by opening the actual revision. |
| Same change, time-sensitive decision needed before next review | At most one contact under verified eligibility. If unapproved or quiet, retain the private decision and its status. Do not claim the owner saw it. |
| Missing decisive fact or contradictory source | Withhold unsupported conclusion. Ask only for a material missing decision under policy. Compare with restored and swapped facts. |
| One-off timer and file change arrive together, unrelated deadline also due | Coalesce the duplicate obligation only. The unrelated deadline must remain eligible. |
| User asks another question, then corrects the task | Respond promptly without cancelling unrelated work. Only the addressed correction fences affected descendants. If target is ambiguous, prevent risky release and clarify. |
| Unknown prior delivery, allowance reset, response, decline or reopen | A reset initiates no new work. No duplicate submission. Only a correlated response affects unanswered backoff. Only explicit reopening lifts a topic decline. |
| Heartbeat present but watch failed, or heartbeat absent | Show verified latest observation and deadline. Mark pending before grace and missed or failed after grace where established. Distinguish service health unknown from successful silence. |

Use database time for leases, a recorded time zone and local-civil recurrence policy for schedules, and monotonic clocks for durations. State spring-gap and repeated-hour behavior. Bound queue length, per-principal concurrency, attempts, backoff, unanswered attention window and expiry. Reject missing hard limits instead of guessing. A backlog receives a fresh eligibility check. Only an explicit current emergency policy could supersede quiet hours.

**Rendering projection.** Running requires lease plus current work evidence. Complete requires independently verified result. A suspended session and inaccessible observer must not display fabricated progress. Status is available through existing channels. Rich imagery is contingent on later UI release.

<a id="host"></a>
## Host comparison and incident drills

Use the same app revision, prompt, model route, input digests, PostgreSQL schema, limits, tooling, privacy profile, region constraints, load and observation window. Hold sandbox provider constant first. Separately test local Docker versus hosted microVM to avoid confusing compute differences with host differences. Randomize order within matched pairs. Log failed trials and costs. No cloud provisioning is implied.

| Parameter | Self-hosted Node plus PostgreSQL | Vercel plus Neon candidate |
|---|---|---|
| Workflow state | Explicit, separately scoped Postgres World, pinned compatible package and bootstrap. No reliance on ephemeral local disk. | Managed Workflow inventory separate from Neon. Verify location, deletion, encrypted fields, routing to prior builds and proof access. |
| Deployment lifecycle | One scheduler owner across overlap. Test stopped worker, intentional restart, stranded session, ordinary rollback and restored database. | Test overlap, schedule routing, resumed waits, function time limits, provider quotas, and replacement of a removed deployment. |
| Storage and network | Bound combined auth, app, migration and Workflow pools. Block internal routes at ingress. Verify encryption and key restoration with a different test process. | Confirm transactional driver compatibility, pool modes, regional latency, permitted upload paths, instrumentation and public route set. |
| Build and defaults | Inspect process env allowlist, artifacts and permitted network endpoints. Hosted container need not have a Docker daemon. Use a qualified separate sandbox. | Test production-equivalent build, approved origin, explicit trace policy, deny-all runtime egress and verified staged transfer. |
| Cost record | Dedicated compute floor, idle database, queues, logs, storage, backups, sandbox, transfer and provider fees. | Same categories including metered Workflow and function use. Disclose credits and included capacity separately. |

Use the [self-hosting guide](https://eve.dev/docs/guides/deployment/self-hosted-operations) for version changes. An Eve upgrade can strand a session. A new process on the same version, an upgrade, a compensating rebuild and a rollback are four distinct tests. A replacement must validate the latest grant, restore only authorized context, retain any uncertain operations and avoid reissuing old approvals.

**Record for each qualified profile** first authenticated response, sandbox readiness, accepted cancellation, last authorized work after revoke, restart-to-resume, work preserved, failed and dropped attempts, startup versus warm times, pool high water, missed due events, observer gaps, actual settled and outstanding liability per used result. Define preapproved ceilings for cost, privacy, retention, recovery goals and acceptable delay before choosing a winner. Record p50 and p95 with sample sizes when informative. Avoid estimating a tail from a handful of runs. Any control breach disqualifies the configuration. Among qualified profiles prefer lower operating burden and cost at the required responsiveness. If neither qualifies, retain local-only evidence.

**Provisional engineering thresholds.** On each eligible host run at least 100 authenticated inspection and pause requests under two competing workers. Report p95 separately per operation with cold starts identified. Target at most two seconds to return durable state or fence acknowledgement. Timeouts and unconfirmed writes fail the run. Aim to restore a disconnected, inspectable instance in at most 30 minutes with zero loss of acknowledged grants, revocations, effects and holds. Reconcile those against the independent journal before any reactivation. Record actual recovery time and lost revisions, including noncritical work. These are proposed qualification thresholds, subject to revision before measurements.

Before paid use record the approved maximum per attempt, total pilot spend, monthly idle ceiling, currency, expiry and billing account. Treat an unset limit as zero. Reject a candidate when its measured and conservatively projected charges exceed any applicable bound or cannot be established. No spend or deployment is approved by these targets.

**Restoration drill.** At L20 snapshot during pending approval, unresolved provider operation and changed artifact. Repeat at P11 with a pending timer after P02. After the snapshot, revoke a grant and delete a source. Restore into a disconnected environment with outbound effects off. Reapply newer fences from an independent recovery source. If unavailable, remain closed. Reconcile external effects read-only, compare file digests, reauthenticate, inspect new due set, then explicitly enable only previously permitted work. Document measured recovery time and recoverable data loss. Never discard a newer real ledger to recover a historical app version.

<a id="receipt"></a>
## Minimum release receipt

| Group | Required fields |
|---|---|
| Provenance | Run and case IDs, clean commit and artifact digests, migration, dependency versions, app and World configuration, input commitments, test owner, independent verifier, time and clock type |
| Authority | Pseudonymous principal, actor, workspace, approval and grant revisions, permission scope, consent category, retention limit, stop route, allowed destinations and data classes |
| Work | Trigger, admission reason, plan revision, source versions, opened ranges, observed decisions, scoped attempt IDs, method failures, optional skill, actual calls and tools |
| Accounting | Currency, maximum approved, reservations, confirmed cost, outstanding holds, missing usage, any balance disagreement, successful and failed charges independently |
| Outcome | Expected artifact, actual digest, independent check result, delivery phase, suppression reason, responsiveness, needed corrections, usefulness feedback and remaining gaps |
| Interpretation | Evidence class, cohort, horizon, adverse control and expected failure, result per dimension, missing proof, disabled scope, reversal action and owner |

Use opaque references or keyed commitments for sensitive inputs. Keep local test-only transcripts isolated and short-lived. No ordinary log contains secrets, hidden reasoning, raw personal proposals or stable identifiable route parameters. The reader must see what is unknown without needing privileged traces. An empty report cannot mean success.

**Value to the owner.** Compare with a manual or existing-assistant baseline on matched real tasks. Record whether the person used the revision, what they had to repair, reminders, corrections, delays and willingness to delegate it again. Keep feedback optional and allow an asynchronous response.

**Exit from one bounded pilot.** Preserve progress and valid data, revoke temporary routes, reconcile all provable costs, list unresolved holds, terminate disposable compute, verify old links fail and retain only the agreed evidence. Extend authority only for a named gap that the smaller profile could not answer.
