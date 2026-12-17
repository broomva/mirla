import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { scripted, syntheticTeam, wait } from "../../apps/worker/handoff.ts";
import { createWorker } from "../../apps/worker/index.ts";
import { Goals } from "../../packages/commitments/goals/index.ts";
import { MAX_RETRY_ATTEMPTS } from "./protocol.mjs";
import { serve } from "./serve.mjs";

const principal = "mirla-compat:user:principal-a";
const signal = new AbortController().signal;
const answer = (status, data) => Response.json(data, { status });
const operation = randomUUID();
const evidence = `citation/${operation}`;
const input = "Check the citation";

async function control() {
	let calls = 0;
	await syntheticTeam(
		scripted((context) => {
			assert.equal(context.assignment.outcome, input);
			calls++;
			return wait;
		}),
		async ({ host, root }) => {
			assert.equal(
				(await createWorker(host, root).dispatch(signal, "request")).status,
				"waiting",
			);
			assert.equal(
				(await createWorker(host, root).dispatch(signal)).status,
				"idle",
			);
			assert.equal(calls, 1);
		},
	);
}

await control();
// A single synthetic goal. The test host, never the model, chooses the
// execution, operation key, capability, lease, retry limit and wake source.
let resumes = 0;
await syntheticTeam(
	scripted((context) => {
		assert.equal(context.assignment.outcome, input);
		assert.deepEqual(context.evidence, [evidence]);
		assert.ok(context.events.includes(`resume/${operation}`));
		resumes++;
		return wait;
	}),
	async ({ host, root, task, db, version }) => {
		const goals = new Goals(db);
		let claim;
		let started;
		let owner;
		let fenced = false;
		let executions = 0;
		async function ledger() {
			const [row] = await db`select count(*)::int as total,
 count(*) filter(where operation_id=${operation} and state='settled')::int as settled,
 count(*) filter(where state<>'settled')::int as pending,
 coalesce(sum(spent),0)::int as spent from billing_receipts`;
			const [{ held }] =
				await db`select coalesce(sum(held),0)::int as held from billing_usage`;
			return { ...row, held, executions, resumes };
		}
		async function route(path, body) {
			if (path === "/control/v1/state") return answer(200, await ledger());
			if (path === "/control/v1/admit") {
				if (
					body.attempts !== MAX_RETRY_ATTEMPTS ||
					body.wake !== "commitments" ||
					typeof body.session !== "string" ||
					!body.session
				)
					return answer(400, {});
				if (claim || fenced) return answer(409, {});
				started = Date.now();
				claim = await goals.claim(root, task, 1, 60000);
				assert(claim);
				owner = body.session;
				// A second worker cannot own this turn.
				assert.equal(
					(await createWorker(host, root).dispatch(signal, "request")).status,
					"idle",
				);
				return answer(200, {
					input: claim.assignment.outcome,
					receipt: evidence,
				});
			}
			if (!claim || fenced) return answer(409, { code: "fenced" });
			const { lease } = claim;
			if (path === "/control/v1/operation") {
				if (body.principal !== principal || body.session !== owner)
					return answer(403, { code: "denied" });
				await goals.available(root, lease);
				const fresh = await goals.start(root, lease, operation, "compute", 1);
				if (fresh) {
					const [artifact] =
						await db`select artifact from commitment_artifact where version=${version} and current`;
					assert.equal(artifact.artifact, "Synthetic citation");
					executions++;
				}
				const result = await goals.recover(
					operation,
					async () => (fresh ? { actual: 1, evidence } : null),
					task,
				);
				assert.equal(result, evidence);
				return answer(200, { replayed: !fresh, evidence });
			}
			if (path !== "/control/v1/rollback") return answer(404, {});
			const before = await ledger();
			if (before.settled !== 1 || before.held || before.pending)
				return answer(409, {});
			fenced = true;
			const settled = await goals.recover(
				operation,
				async () => {
					throw Error("Unexpected redispatch");
				},
				task,
			);
			assert.equal(settled, evidence);
			await goals.checkpoint(
				root,
				lease,
				{
					progress: JSON.stringify({
						version: 1,
						profile: "synthetic",
						grant: root.grantRevision,
						agentId: root.agentId,
						agentRevision: root.agentRevision,
						task,
						revision: lease.revision,
						started,
						recent: [],
						events: [],
						level: "default",
						reason: "rollback",
					}),
					evidence: [settled],
					artifacts: [],
					questions: [],
				},
				{ reason: "rollback", at: null },
			);
			await assert.rejects(goals.available(root, lease), {
				message: "Stale lease",
			});
			assert(
				await goals.wake(root, task, lease.revision, `resume/${operation}`),
			);
			assert.equal(
				(await createWorker(host, root).dispatch(signal)).status,
				"waiting",
			);
			assert.equal(
				(await createWorker(host, root).dispatch(signal)).status,
				"idle",
			);
			return answer(200, await ledger());
		}
		await serve(route, () => {
			fenced = true;
		});
	},
);
