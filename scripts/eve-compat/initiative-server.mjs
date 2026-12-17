import assert from "node:assert/strict";
import {
	call,
	messages,
	scripted,
	syntheticTeam,
	wait,
} from "../../apps/worker/handoff.ts";
import { createWorker, runBranch } from "../../apps/worker/index.ts";
import { Goals } from "../../packages/commitments/goals/index.ts";
import { ExecutionDenied } from "../../packages/identity/index.ts";
import { serve } from "./serve.mjs";

const signal = new AbortController().signal;
const answer = (status, data = {}) => Response.json(data, { status });
let calls = 0;
let reopened = false;
const model = scripted((c) => {
	calls++;
	if (c.capabilities.includes("agents.message")) {
		const [request] = messages(c);
		assert.equal(request.inputs.report.artifact, "Synthetic citation");
		return call("agents.message", {
			kind: "work.completed",
			cause: request.id,
			requestId: "done",
			resource: "report",
			version: c.assignment.inputs.report,
		});
	}
	if (!c.evidence.length) return call("agents.discover", {});
	if (c.evidence.length === 1)
		return call("agents.delegate", {
			recipient: JSON.parse(c.evidence[0]).peers[0].agentId,
			requestId: "review",
			inputs: c.assignment.inputs,
			outcome: "Verify",
			stop: "One citation",
			share: 8,
		});
	if (messages(c).length) {
		const [reply] = messages(c);
		assert.equal(reply.kind, "work.completed");
		assert.equal(reply.artifact, "Synthetic citation");
		reopened = true;
	}
	return wait;
});

await syntheticTeam(model, async ({ host, root, peer, db, task }) => {
	const goals = new Goals(db);
	let session;
	let consumed = false;
	let retire = false;
	let attempts = 0;
	async function ledger() {
		const [row] =
			await db`select coalesce(sum(spent),0)::int as spent,coalesce(sum(held),0)::int as held,
 (select count(*)::int from agent_event where cause is null) as requests,
 (select count(*)::int from agent_event where cause is not null) as replies,
 (select count(*)::int from commitment_event where event_id like 'child/%') as wakes,
 (select count(*)::int from delivery_receipt) as notices from billing_usage`;
		assert.equal(
			(await db`select from billing_receipts where state<>'settled'`).length,
			0,
		);
		assert.equal(
			(await db`select from commitment_task where fence is not null`).length,
			0,
		);
		return row;
	}
	async function route(path, body) {
		if (
			path === "/control/v1/bind" &&
			!session &&
			typeof body.session === "string" &&
			body.session
		) {
			session = body.session;
			return answer(200, await ledger());
		}
		if (path === "/control/v1/operation") attempts++;
		if (!session || body.session !== session) return answer(403);
		if (path === "/control/v1/attempts") return answer(200, { attempts });
		if (path === "/control/v1/state") return answer(200, await ledger());
		if (path === "/control/v1/retire") {
			retire = true;
			return answer(200);
		}
		if (path === "/control/v1/supersede") {
			await goals.steer(root, 1, {
				outcome: "Review a different citation",
				deadline: new Date(Date.now() + 60000),
			});
			return answer(200);
		}
		if (
			path !== "/control/v1/operation" ||
			body.principal !== "mirla-compat:user:principal-a"
		)
			return answer(403);
		// This single-use fixture has exactly one action at revision one. The
		// signed control serializes steering with dispatch. Never hold a lease
		// while the Eve interaction waits for an answer.
		if (consumed) return answer(409, { result: "consumed" });
		consumed = true;
		const current = await goals.inspect(root);
		if (current.revision !== 1)
			return answer(409, { result: "superseded", revision: current.revision });
		if (current.needsReassessment || current.status !== "active")
			return answer(409, { result: "inactive" });
		assert.equal(
			(await createWorker(host, root).dispatch(signal, "request")).status,
			"waiting",
		);
		const requests =
			await db`select id,branch from agent_event where cause is null`;
		assert.equal(requests.length, 1);
		const [{ id, branch }] = requests;
		if (retire) {
			const before = calls;
			await db`update agent_identity set state='retired' where person_id=${peer.personId} and agent_id=${peer.agentId}`;
			await assert.rejects(
				runBranch(host, peer, branch, 1, signal),
				ExecutionDenied,
			);
			assert.equal(calls, before);
			// Retirement signals the parent once, without a successful reply.
			assert.equal(
				(
					await db`select from commitment_task t join commitment_event ev on ev.task=t.parent and ev.revision=t.revision
 where t.id=${branch} and t.parent=${task} and t.state='cancelled' and ev.event_id='child/'||t.id and not ev.processed`
				).length,
				1,
			);
			return answer(403, { result: "peer unavailable" });
		}
		const controller = new AbortController();
		const crash = {
			...host,
			start(turn) {
				return {
					...host.start(turn),
					async check() {
						controller.abort();
						throw Error("Interrupted after settlement");
					},
				};
			},
		};
		assert.equal(
			await runBranch(crash, peer, branch, 1, controller.signal),
			"interrupted",
		);
		assert.equal(controller.signal.aborted, true);
		const before = calls;
		// Verify both child charges before granting a replacement lease.
		// The outbox row alone cannot establish settlement of the tool.
		async function childReceipts(finalized) {
			const rows =
				await db`select f.operation_id,f.capability,u.spent::int as spent,f.evidence,w.evidence as receipt
 from commitment_effect f join billing_usage u using(operation_id)
 left join worker_receipt w using(operation_id)
 where f.task=${branch} and f.revision=1 and u.state='settled' and not u.invalid
 and u.held=0 and u.person_id=${peer.personId} and u.workspace_id=${peer.workspaceId}
 and u.goal_id=${peer.goalId} and u.grant_revision=${peer.grantRevision} and u.resource='tokens'
 order by f.capability`;
			assert.deepEqual(
				rows.map((r) => [r.capability, r.spent]),
				[
					["agents.message", 0],
					["compute", 1],
				],
			);
			const [tool] = rows;
			assert.equal(JSON.parse(tool.evidence).evidence, tool.receipt);
			const replies =
				await db`select id from agent_event where branch=${branch} and cause=${id}
 and sender=${peer.agentId} and recipient=${root.agentId} and revision=1
 and kind='work.completed' and finalized=${finalized}`;
			assert.equal(replies.length, 1);
			assert.deepEqual(JSON.parse(tool.receipt), {
				event: replies[0].id,
				branch,
				kind: "work.completed",
			});
			return rows;
		}
		async function parentWakes() {
			const rows =
				await db`select processed from commitment_event where task=${task} and revision=1 and event_id=${`child/${branch}`}`;
			return rows.map((row) => row.processed);
		}
		const settled = await childReceipts(false);
		assert.deepEqual(await parentWakes(), []);
		await goals.wake(peer, branch, 1, "resume");
		assert.equal(await runBranch(host, peer, branch, 1, signal), "complete");
		assert.equal(calls, before);
		assert.deepEqual(await childReceipts(true), settled);
		assert.deepEqual(await parentWakes(), [false]);
		// Do not forward a completion hook. A new worker reopens the durable inbox.
		assert.equal(
			(await createWorker(host, root).dispatch(signal)).status,
			"waiting",
		);
		assert.ok(reopened);
		assert.deepEqual(await parentWakes(), [true]);
		assert.equal(
			(
				await db`select from commitment_task t join commitment_event ev on ev.task=t.parent and ev.revision=t.revision
 where t.id=${branch} and t.parent=${task} and t.state='complete' and ev.event_id='child/'||t.id and ev.processed`
			).length,
			1,
		);
		const final = await ledger();
		const beforeIdle = calls;
		assert.equal(
			(await createWorker(host, root).dispatch(signal)).status,
			"idle",
		);
		assert.equal(calls, beforeIdle);
		assert.deepEqual(await ledger(), final);
		return answer(200, { result: "verified" });
	}
	await serve(route, () => {
		consumed = true;
	});
});
