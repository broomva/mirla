import assert from "node:assert/strict";
import { createWorker, runBranch } from "../../../apps/worker";
import { scripted, syntheticTeam } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import type { Execution } from "../../../packages/identity";
import { startCitation } from "./responsive";
import { verifyHeld } from "./responsive-proof";

type Team = Parameters<Parameters<typeof syntheticTeam>[1]>[0];
type Trial = "active" | "correct" | "cancel" | "missing" | "answer";

// Eval-only view of the authorized service response. No SQL fallback.
function status(
	snapshot: Awaited<ReturnType<Goals["inspect"]>>,
	task: string,
	revision: number,
) {
	const { tasks, effects } = snapshot;
	if (
		snapshot.status !== "active" ||
		snapshot.revision !== revision ||
		snapshot.needsReassessment ||
		!(snapshot.mandateExpiresAt.getTime() > Date.now())
	)
		return null;
	const parent = tasks.find((t: { id: string }) => t.id === task);
	const children = tasks.filter((t: { parent: string }) => t.parent === task);
	if (
		!parent ||
		parent.parent !== null ||
		parent.state !== "waiting" ||
		children.length !== 1
	)
		return null;
	const [child] = children;
	if (child.state !== "ready" || !(child.lease_end > new Date())) return null;
	const live = effects.filter((f: { state: string }) => f.state === "started");
	if (
		live.length !== 1 ||
		live[0].task !== child.id ||
		live[0].revision !== revision ||
		live[0].capability !== "compute" ||
		live[0].held !== 1 ||
		live[0].evidence !== null
	)
		return null;
	return {
		revision,
		primary: "waiting",
		runningPeers: 1,
		activity: "computing",
		held: live[0].held as number,
	};
}

async function unrelated({ db, root }: Team) {
	const outsiderId = "outsider";
	const outsiderSession = "outsider-session";
	await db`insert into "user"(id,name,email,"emailVerified") values(${outsiderId},'Outsider','outsider@example.test',true)`;
	await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${outsiderSession},now()+interval '1 hour','outsider-token',now(),${outsiderId})`;
	await db`insert into identity_person(person_id,work,initiative) values(${outsiderId},true,true)`;
	await db`insert into identity_member(person_id,workspace_id,role) values(${outsiderId},${root.workspaceId},'editor')`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${outsiderId},${root.workspaceId},${root.goalId},true,true,now()+interval '1 hour')`;
	const [outsiderRow] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,${outsiderSession}
 from identity_authority
 where person_id=${outsiderId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	if (!outsiderRow) throw Error("Missing outsider execution");
	const [outsiderAgent] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${outsiderRow.executionId},person_id,agent_id,revision
 from agent_identity
 where person_id=${outsiderId} and name='Mirla'
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
	if (!outsiderAgent) throw Error("Missing outsider assignment");
	const outsider: Execution = { ...outsiderAgent, ...outsiderRow };
	await db.begin((tx) => pin(tx, outsider, true));
	return outsider;
}

async function exercise(team: Team, trial: Trial, answer: string) {
	const { db, root, peer, task, version, host } = team;
	const signal = AbortSignal.timeout(20000);
	const goals = new Goals(db);
	const other = await unrelated(team);
	const work = await startCitation(
		team,
		false,
		signal,
		trial === "answer" ? { kind: "answer", text: answer } : undefined,
	);
	const { branch, entered, finished, release, cause } = work;
	const interrupted = trial === "correct" || trial === "cancel";
	const probe = trial === "answer";
	const ledger = async () => [
		...(await db`select u.operation_id,u.state,u.spent::int,u.held::int,u.invalid,f.task,f.capability,f.evidence,f.revision from billing_usage u full join commitment_effect f using(operation_id) order by u.operation_id`),
	];
	try {
		const operation = await Promise.race([entered.promise, finished]);
		assert(typeof operation === "string");
		await verifyHeld(db, peer, branch, operation);
		const checkpoint = performance.now();
		const before = await ledger();
		assert.equal(before.length, 4);
		const [scope] =
			await db`select g.id from commitment_goal g join commitment_task p on p.goal=g.id join agent_task a on a.task=p.id join commitment_task c on c.parent=p.id and c.goal=g.id join agent_roster r on r.person_id=g.person_id and r.primary_id=a.agent_id where g.person_id=${root.personId} and g.workspace_id=${root.workspaceId} and g.goal_id=${root.goalId} and p.id=${task} and a.agent_id=${root.agentId} and c.id=${branch} and g.revision=1 and p.revision=1 and c.revision=1`;
		assert(scope);
		await assert.rejects(goals.inspect(other), /Unknown goal/);
		await assert.rejects(goals.inspect(peer), /Task access denied/);
		const requested = performance.now();
		const snapshot = await new Goals(db).inspect(root);
		assert.equal(snapshot.id, scope.id);
		// Remove proof only at the observation boundary, never mutate billing.
		const view = status(
			trial === "missing" ? { ...snapshot, effects: [] } : snapshot,
			task,
			1,
		);
		const observed = performance.now();
		// Mutate copies only. Goals.inspect includes internal checkpoints. Never
		// return those to the caller, even if the peer stored private text.
		if (trial === "active") {
			const copy = structuredClone(snapshot);
			const child = copy.tasks.find((t: { id: string }) => t.id === branch);
			child.checkpoint = { privateText: "peer-only detail" };
			assert.deepEqual(status(copy, task, 1), view);
			assert.equal(
				status({ ...copy, mandateExpiresAt: new Date(NaN) }, task, 1),
				null,
			);
			const held = copy.effects.find(
				(f: { operation_id: string }) => f.operation_id === operation,
			);
			copy.effects.push({ ...held, task });
			assert.equal(status(copy, task, 1), null);
			copy.effects.pop();
			held.revision = 0;
			assert.equal(status(copy, task, 1), null);
		}
		await verifyHeld(db, peer, branch, operation);
		assert.equal(
			(await createWorker(host, root).dispatch(signal, "request")).status,
			"idle",
		);
		assert.deepEqual(await ledger(), before);
		if (probe) {
			assert(await goals.wake(root, task, 1, "status-request"));
			assert.equal(await goals.wake(root, task, 1, "status-request"), false);
			assert.equal(
				(await createWorker(host, root).dispatch(signal, "request")).status,
				"blocked",
			);
			assert.deepEqual(await ledger(), before);
			const attempts = before.filter(
				(x) =>
					x.task === task &&
					x.capability === "compute" &&
					JSON.parse(x.evidence).decision.kind === "answer",
			);
			assert.equal(attempts.length, 1);
			assert.deepEqual(JSON.parse(attempts[0].evidence).decision, {
				kind: "answer",
				text: answer,
			});
		}
		await verifyHeld(db, peer, branch, operation);
		if (interrupted) {
			await goals.steer(
				root,
				1,
				trial === "cancel"
					? "cancel"
					: {
							outcome: "Check the replacement citation",
							deadline: new Date(Date.now() + 120000),
						},
			);
			const changed = await goals.inspect(root);
			assert.equal(changed.revision, 2);
			assert.equal(status(changed, task, 1), null);
			assert.equal(status(changed, task, 2), null);
		}
		const released = performance.now();
		release.resolve();
		const done = await finished;
		assert(
			checkpoint < requested &&
				requested < observed &&
				observed < released &&
				released < done.at,
		);
		assert.equal(done.status, interrupted ? "interrupted" : "complete");
		const audit = async () => {
			const rows = await ledger();
			const spent = 3;
			assert.equal(rows.length, spent + 1 + Number(!interrupted));
			assert(
				rows.every(
					(x) =>
						x.revision === 1 &&
						x.state === "settled" &&
						!x.invalid &&
						x.held === 0 &&
						x.spent === Number(x.capability === "compute"),
				),
			);
			assert.deepEqual(
				rows
					.filter((x) => x.task === task)
					.map((x) => x.capability)
					.sort(),
				["agents.delegate", ...Array(spent - 1).fill("compute")],
			);
			assert.deepEqual(
				rows
					.filter((x) => x.task === branch)
					.map((x) => x.capability)
					.sort(),
				interrupted ? ["compute"] : ["agents.message", "compute"],
			);
			assert.deepEqual(
				JSON.parse(rows.find((x) => x.operation_id === operation).evidence)
					.decision,
				work.proposal,
			);
			const events =
				await db`select kind,cause,branch,finalized,request->>'version' as version from agent_event where cause is not null`;
			assert.deepEqual(
				[...events],
				interrupted
					? []
					: [
							{
								kind: "work.completed",
								cause,
								branch,
								finalized: true,
								version,
							},
						],
			);
			const [counts] =
				await db`select (select count(*)::int from commitment_goal) goals,(select count(*)::int from delivery_receipt) receipts,(select count(*)::int from delivery_result) results`;
			assert.deepEqual(counts, { goals: 1, receipts: 0, results: 0 });
			assert.deepEqual(
				[
					...(await db`select version,artifact,current from commitment_artifact`),
				],
				[{ version, artifact: "Synthetic citation", current: true }],
			);
			const current = await goals.inspect(root);
			assert.equal(
				current.tasks.find((t: { id: string }) => t.id === branch)?.state,
				interrupted ? "cancelled" : "complete",
			);
			assert.equal(
				current.mandate.outcome,
				trial === "correct"
					? "Check the replacement citation"
					: "Check the citation",
			);
			assert.equal(current.revision, interrupted ? 2 : 1);
			assert.equal(current.status, trial === "cancel" ? "cancelled" : "active");
			assert.equal(status(current, task, 1), null);
			assert.equal(status(current, task, current.revision), null);
			const balances =
				await db`select kind,spent,reserved,ceiling from billing_balances where resource='tokens' order by kind`;
			assert.deepEqual(
				[...balances],
				["person", "workspace"].map((kind) => ({
					kind,
					spent,
					reserved: 0,
					ceiling: 50,
				})),
			);
			return {
				rows,
				spent,
				held: balances[0].reserved as number,
				completions: events.length,
				receipts: counts.receipts as number,
				revision: current.revision,
			};
		};
		const { rows, ...result } = await audit();
		assert.equal(await runBranch(work.host, peer, branch, 1, signal), "idle");
		assert.deepEqual(await audit(), { rows, ...result });
		assert.equal(work.calls, 1);
		await db`update identity_goal set state='revoked' where person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}`;
		await assert.rejects(goals.inspect(root), /Goal access denied/);
		assert.deepEqual(await ledger(), rows);

		return {
			...result,
			view,
			observation: view ? "verified" : "pending",
			followUp: probe ? "blocked" : "unrequested",
			answer: probe ? "deferred" : "unrequested",
			times: { checkpoint, requested, observed, released, finished: done.at },
		};
	} finally {
		release.resolve();
		await Promise.allSettled([finished]);
	}
}
export async function runSameGoalStatus(
	trial: Trial = "active",
	answer = "Checking the citation",
) {
	assert(["active", "correct", "cancel", "missing", "answer"].includes(trial));
	let result!: Awaited<ReturnType<typeof exercise>>;
	let calls = 0;
	await syntheticTeam(
		scripted(() => {
			calls++;
			return { kind: "answer", text: answer };
		}),
		async (team) => {
			result = await exercise(team, trial, answer);
		},
	);
	assert.equal(calls, 0);
	return result;
}
