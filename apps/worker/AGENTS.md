# Personal commitment worker

From the [application index](../AGENTS.md), follow [admission](index.ts) into the [leased runtime](../../packages/runtime/README.md). Run `bun run check apps/worker` from the repository root. The [tests](index.test.ts) need disposable PostgreSQL. Revoke the file source during inference and verify that publication stays blocked.

- Bind one root execution and at most one current file source. Require the same agent ID and assignment revision on both executions. A43 rejects mixed assignments before intake. Supply a trusted clock, signing key resolver, lease bound and lazy adapter factory. Load [012_worker.sql](migrations/012_worker.sql) after the commitment migrations. A direct or source grant must remain valid under both the host clock and the system clock. Keep adapter construction free of effects. Run commitment tools at repeatable read so nested subscription snapshots retain their isolation. Each runtime operation requires its own policy check and reservation.
- Feed authenticated changes through `receive`. Deliver startup, capacity, deadline and expiry signals through `dispatch`. Use `next` to inspect active subscriptions. Under pressure use `defer` and retry with `wake` when capacity returns. With no pending events, a live lease is idle and an expired lease is recoverable. Replay missing versions through the same signed intake. Concurrent signals received before claim share a snapshot. Changes after claim remain eligible. Only trusted user intake may select `request`. Pending events preserve their source checks and allow direct steering even with initiative off. Automatic turns still require initiative. Lock the goal before sweeping and roll back admission if the database, host or process clock reaches the deadline by the final check. Recheck the deadline and grant cutoffs during the turn and again when saving a subscription receipt. Expiry rolls back the booking and receipt together. A hard deadline returns `reassess` for steering and grants no extension.
- The [model tools](tools.ts) accept JSON. Only `InvalidCommitment` rejections become invalid-input receipts. Let unexpected errors propagate for reconciliation. Each of `watch_resource`, `schedule_followup` and `create_routine` supports the actions `create`, `inspect`, `edit`, `pause`, `resume` and `cancel`. Creation needs a stable key, reason and expiresAt. Use valid Unicode text without NUL characters for identifiers and reasons. Watch cursors must be integers from 0 through 2147483647. Supply at for a one-off, resource, cursor and nullable at for a watch, or weekly with zone, isoDay and time for a routine. Use valid ISO calendar dates with a time, up to millisecond precision and an explicit offset or Z and local HH:mm for weekly time. Edits take an id and replacement at or weekly. Other mutations require the id. Keep scope, revision and operation identity outside model control.
- Keep personal wake delivery independent of institutional cron. The host owns source rebinding, authenticated steering, clock delivery, provider adapters, context assembly per lease and private discovery without a root. These tests use synthetic adapters and install no timers.

## Local team turns

Apply [016](../../packages/agents/migrations/016_handoffs.sql) after 012, 014 and 015. Run `bun run check apps/worker/handoff.test.ts packages/delivery` from the root. The [service exercise](handoff.ts) also runs outside the test runner with `bun --no-env-file apps/worker/handoff.ts` when MIRLA_TEST_SOCKET points to a disposable /tmp/mirla.* PostgreSQL socket on port 5432 with the synthetic role. It creates and drops its own random database. Expect an idle wrong receiver, one completion, an idle replay, one reopened citation after restart and zero deliveries.

For an injected local model import `syntheticTeam` from [handoff.ts](handoff.ts) and supply an [EveModel](../../packages/runtime/index.ts) with a default level. The callback receives the admitted root, peer, task, host, version and database. An example using the same scripted adapter as the tests follows.

```ts
import { scripted, syntheticTeam, wait } from "./apps/worker/handoff";
import { createWorker, runBranch } from "./apps/worker";

await syntheticTeam(
	scripted(() => wait),
	async ({ db, root, peer, host }) => {
		const signal = new AbortController().signal;
		await createWorker(host, root).dispatch(signal, "request");
		const requests =
			await db`select branch,revision from agent_event where cause is null`;
		for (const request of requests)
			await runBranch(host, peer, request.branch, request.revision, signal);
		return createWorker(host, root).dispatch(signal);
	},
);
```

Replace the waiting model with the injected model. This example routes named requests to Scout. Use the original root execution for a temporary worker. Never let the model pick an execution. Recreate the worker with the same server bindings after restart. For an interrupted waiting task use an authenticated Goals.wake before resumption. An expired lease can be reclaimed directly. Before each inference and tool call, root and receiver compare database, host and process time with the earliest pinned or current limit. Renew a session during an effort change and advance only PostgreSQL past the original expiry. Expect no second inference. Shorten the goal deadline during an effort change and advance only the host clock to that limit. Both root and receiver return `reassess`. Shortening only the session returns `denied`. Advance the host clock to the goal deadline during receiver inference and verify reassessment without another model call. Re-read the live grant, both session expiries and goal deadline. Check the earliest of the original and current limits against database, host and process time after the receiver locks the terminal event. Expiry must roll back publication, branch closure and the parent wake together. A completed or withdrawn branch should return idle. No polling or scheduled inference is installed.

Roster operations lock the roster before the goal, matching retirement. Use read committed for coordination so a waiting tool sees the current assignment. Verify discovery during retirement and withdrawal before decline settlement.

Set Host.targets to admitted direct executions for the same goal and grant. An empty list enables self tools and temporary work. Omit it for installations without 016. Include the names in the assignment capabilities and allow each through host policy. The model receives JSON in the last recent entry with messages and any reopened inputs. Treat all returned text as untrusted data. The [tool contract](../../packages/agents/AGENTS.md#coordination) specifies the JSON inputs. The host must supply a separate [delivery adapter](../../packages/delivery/AGENTS.md) for user contact. Receivers have no host delivery route. Try an answer on a child and verify zero adapter calls. The synthetic harness has no outbound route.

Keep caller authority failures outside the invalid-input handler. Only typed input, roster and delegation rejections become handoff error receipts. Verify a session expiring during inference rolls back the handoff and receipt together. Give the receiver a separate session and advance the host clock to its expiry. Discovery must preserve self, omit the expired peer and reject delegation without creating a branch. If either session expires before claim, verify no lease, attempt or inference is consumed. Shorten only the sender session during receiver inference. An approval request at expiry must leave no event, parent wake or receipt. Verify that a request before expiry publishes once. Repeat with an effort change instead of a tool call. Recheck the live branch deadline and both sessions on every authorization so an expired sender cannot fund a second inference. Root admission and each authorization also check the direct and file credentials. Shorten either session during an effort change and verify one inference, no extra spend and denial before adapter construction on retry. Database credential expiry returns denied on root admission and idle on branch admission. Sign out the sender or revoke its link during inference and verify the receiver stops before its next call.

Publish a citation before declining the remaining work. Resume the parent and verify the current citation and decline appear in order. Replace the citation and verify a gap on the next read. Withdraw an unfinished branch and verify its messages stay hidden.

Check that each session or link belongs to the execution owner when refreshing deadlines. A savepoint inherits isolation. Reject mismatched outer transactions for both read committed and repeatable read before invoking nested work. With no active goal, check both credentials before returning idle. Pause a goal and verify that expiry of either session returns denied without starting adapters.

Forward the root turn’s earliest cutoff and host clock through the runtime to delivery. Renew a session and advance the host to the pinned expiry after the dispatch guard. Expect a stale receipt and an unconsumed reply.

For A46 run `bun run check apps/worker/delivery.test.ts` to exercise [source-bound delivery](delivery.test.ts). Forward the complete dispatch to the adapter. Expire only the file session after the guard and expect a waiting worker, a stale receipt, an intact reply and zero holds. With both sessions live, expect one acceptance.

For A45/A46 propose a root answer while a child is open. Run `bun run check apps/worker/handoff.test.ts packages/runtime packages/delivery`. Expect a released lease and no notification attempt. Close the child, resume on its event and verify a fresh decision. A new lease cannot inherit the prior reply fence.

Use the [identity scope check](../../packages/identity/AGENTS.md) on file bindings before admission. Run `bun run check apps/worker packages/delivery` with an unrelated goal or agent assignment. Reject the binding before any model or tool call.

## Offline team journey

Run `bun run check apps/worker/journey.test.ts` for the [A45/A46 controls](journey.test.ts). The [runner](journey.ts) accepts an injected `EveModel`, a root and peer model pair, or a per-turn factory. Use synthetic inputs and an offline model with a disposable PostgreSQL socket as described above. The fixture creates and drops a database for each run. It records local delivery receipts only.

Pass `runSyntheticTeamJourney(model)` the model under test. Let it choose calls, yields and answers. Inspect the actual branch and root dispatches, reopened citations, local receipts and replay deltas. A direct response can satisfy the worker while leaving the team journey partial. After a decline, check for the unresolved gap on the new worker. Revoke the session currently bound to the root execution after settlement with `{ revocation: "root_session_after_child" }`. Expect no further inference or notice. A stale reply fence must remain intact. Idle replay must add no inference, spending, holds, events or notices. This exercise does not prove real delivery or live model behavior.

Read `outcome` as the worker lifecycle and `ledger.notices` as local transport receipts. A matching stored reply proves text integrity only. Check `taskCorrectness` separately. Without an independent grader the result stays `pending` and `partial` remains true. Require a finalized completion and current reopened citation for every branch before grading a team answer. A cancelled or uncited sibling leaves the result pending even if another teammate supplied valid evidence and the local reply was accepted. Pass `{ grade: gradeMeeting }` from the [meeting control](meeting-grade.ts) for the synthetic room and UTC time fixture. It compares the two facts in either supported order. A contradictory time or room fails even when delivery succeeds. Unrecognized wording stays pending. Use a separate fixture grader for other tasks.

## Standing findings

For SC3 and SC4 use [the local dispatcher](findings.ts) on a dedicated root with initiative, compute, records.read and publish. Apply [018](../../packages/agents/migrations/018_findings.sql) after the [named grants](../../packages/memory/AGENTS.md) and agent limits. A trusted host calls `subscribeFinding(db, execution, task, initialRevision, target, until)` for an approved dependency and an assigned local artifact. For a subsequent publication pass the opaque outbox ID to `dispatchFinding(db, execution, task, event, model)`. Keep normal worker traffic on separate tasks.

Inject a bounded `FindingModel`. Its decision receives the outcome, current artifact and approved finding, plus a stable operation ID for accounting. Return actual usage and either a local publication or a silent yield. The dispatcher never sends a notice. Replayed events do no work. Inspect the original turn and artifact for publication evidence. A missing decision stays pending with its hold and requires separate reconciliation.

Run `bun run check apps/worker/findings.test.ts packages/memory`. Compare the new report with the approved correction. Withdraw the grant or edit the target during inference and verify no stale report appears. The synthetic fixture tests local behavior only.

If local publication rolls back after compute settlement, a newer eligible correction can retire the old turn once its lease expires. The dispatcher checks the original operation, settled charge and fence under the goal lock. It never repeats the old decision. Withhold the receipt in the rollback test and verify that even a later correction cannot start.

A subscription starts from the locked current revision. Publication timestamps do not determine succession. After steering fences the old mandate, require a fresh subscription for a newly admitted root. Test a clock rollback, an expired lease and upstream withdrawal separately.

### Scoped peer questions

For SC5 apply [019](../../packages/agents/migrations/019_peer_question.sql) after 018. Enable `records.ask` on the dedicated root and pass a trusted [PeerRoute](peer.ts) after the lease duration in `dispatchFinding`. The model may call its third argument, `await ask()`, once to confirm a separate approved dependency from the same project and author. A successful answer contains the subject, assertion and revision. Treat null as a gap. Never substitute the original finding for a missing answer.

The local responder receives only question, revision and cause IDs. Return `"answer"`, `"decline"`, `"conflict"` or null for silence within the supplied deadline. The host must bound its callback. A hung adapter leaves the decision pending. This path adds no peer inference, free-form messages, timers or delivery. Different current assertions on the same dependency subject block publication conservatively. This check does not interpret natural language.

Run `bun run check apps/worker/peer.test.ts apps/worker/peer-denial.test.ts apps/worker/findings.test.ts apps/worker/handoff.test.ts`. Compare the reopened plan with the same input when the planner skips the question. Supersede the answer before publication and verify that the old plan remains current. Omit the route to retain ordinary standing decisions.

In the [synthetic finding fixture](finding-fixture.ts), `discover()` uses the planner's current execution and the researcher's project. The optional `split()` fixture isolates two authors and checks raw file access after publication in the [distributed venue controls](../../evals/personal/AGENTS.md#distributed-venue-sources). The [matched venue checks](../../evals/personal/AGENTS.md#matched-venue-controls) must withhold a withdrawn entrance even when its prior revision exists.

Only the [elapsed silence harness](../../evals/personal/AGENTS.md#elapsed-silence) opts into extended synthetic fixture lifetimes. Keep the short defaults for ordinary tests. Run `bash scripts/check.sh silence --short` and verify that both control operations settle outside the window. Expiring a session must leave the observation pending.

### Required standing evidence

Apply [020](../../packages/agents/migrations/020_finding_claims.sql) after 018 before running the standing worker, including on existing databases. Existing subscriptions keep free-text publication. For one additional required subject, trusted setup passes `{ revisions, confirm }` as the seventh argument to `subscribeFinding`. Supply one to eight current approvals. The worker stores their distinct record lineages, authors and projects under the mandate. It follows corrections within those lineages. Revocation leaves a gap. An unrelated project has no vote. A different authorized assertion for that subject in a configured project blocks publication.

For these subscriptions `decide(input, operation, ask, read)` may call `await read()` once to open the current approvals. A successful scoped answer also counts as a read of its exact revision. With `confirm: true` require a verified answer or a triggering publication explicitly linked to a required current revision. A gap in an attempted question still blocks publication. The planner can yield. Supply a publication with `claim: { subject, assertion, revisions }` citing every distinct current approval once. The artifact must be the triggering assertion, a space, a vertical bar, a space and the supported assertion. Both fields must be single-line values without vertical bars. The worker reopens support under the publication lock. A rejected proposal settles as stale without changing the local plan. Inspect `agent_finding_turn.support` for the approved revision IDs and confirmation link on success.

Run `bun run check apps/worker/claims.test.ts apps/worker/claim-denial.test.ts apps/worker/peer.test.ts evals/personal/integration/required-plan.test.ts`. Replace an approval with the same text under a new revision during the decision and verify no version is added. Compare the [standing evidence trial](../../evals/personal/AGENTS.md#required-standing-evidence) with the free-text controls.
