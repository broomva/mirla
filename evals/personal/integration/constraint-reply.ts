import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import {
	type LateCase,
	lateCases,
	lateReceipt,
	prepareProof,
} from "./constraint-late";
import { replyProcess, withdraw } from "./constraint-reply-worker";

export type ReplyCase =
	"match" | "unavailable" | "withdraw-before" | "withdraw-after" | LateCase;

export async function exerciseReply(
	db: SQL,
	root: Execution,
	task: string,
	base: string,
	expected: string,
	mode: ReplyCase,
) {
	assert(
		[
			"match",
			"unavailable",
			"withdraw-before",
			"withdraw-after",
			...lateCases,
		].includes(mode),
	);
	const late = lateCases.find((value) => value === mode);
	await prepareProof(db);
	const [file] =
		await db`select version,artifact,goal from commitment_artifact where current and not conflict and resource='report' and base=${base}`;
	assert.equal(file.artifact, expected);
	const version: string = file.version;
	const [{ link }] =
		await db`insert into identity_link(person_id,channel,subject,proof_id)
 values(${root.personId},'local','private-reply',${crypto.randomUUID()}) returning link_id as link`;
	await db`insert into delivery_policy(goal,evidence,preferences,interruption_cost,link,channel,opens_at,closes_at,fresh_until,zone)
 values(${file.goal},${version},'Requested local reply only','Direct request',${link},'local',now(),now()+interval '2 minutes',now()+interval '2 minutes','UTC')`;
	// Count adapter invocations independently of the sink's deduplication key.
	await db`create table reply_attempt(operation text not null,phase text not null,result uuid,
 execution uuid not null,fence uuid not null,link uuid)`;
	const ledger =
		async () => db`select operation_id,task,revision,capability,evidence,state,spent::int,held::int,invalid,maximum::int,
 person_id,workspace_id,goal_id,grant_revision from commitment_effect full join billing_usage using(operation_id) order by operation_id`;
	const original = [...(await ledger())];
	assert.equal(original.length, 6);
	const goals = new Goals(db);
	assert(await goals.wake(root, task, 2, `reply/${version}`));
	await replyProcess(db, root, mode === "withdraw-before" ? mode : "send");
	let withdrawn = false;
	const denied = mode === "withdraw-before";
	const [dead] =
		await db`select fence from commitment_task where id=${task} and lease_end>clock_timestamp()`;
	assert(dead?.fence);
	const sink = async () => {
		const receipts = await db`select * from delivery_receipt`;
		const results = await db`select * from delivery_result`;
		assert.equal(receipts.length, 1);
		assert.equal(results.length, 1);
		const [r] = receipts,
			[d] = results;
		const attempts = await db`select * from reply_attempt`;
		assert.equal(attempts.length, 1);
		assert.deepEqual(attempts[0], {
			phase: denied ? "withdraw-before" : "send",
			operation: r.operation_id,
			result: d.id,
			execution: root.executionId,
			fence: dead.fence,
			link,
		});
		assert.equal(r.result, d.id);
		assert.equal(r.goal, file.goal);
		assert.equal(d.goal, file.goal);
		assert.equal(d.goal_revision, 2);
		assert.equal(d.fence, dead.fence);
		assert.equal(d.grant_revision, root.grantRevision);
		assert.equal(d.artifact, expected);
		assert.equal(d.evidence, version);
		assert.equal(r.evidence, version);
		assert.equal(r.channel, "local");
		assert.equal(r.link, link);
		assert.equal(r.outcome, denied ? "denied" : "accepted");
		return { r, d, attempts: attempts.length };
	};
	const committed = await sink();
	const operation: string = committed.r.operation_id;
	const otherOperations = async () =>
		(await ledger()).filter(
			(row: { operation_id: string }) => row.operation_id !== operation,
		);
	const baseline = await otherOperations();
	async function inspect(state: "started" | "pending" | "settled") {
		assert.deepEqual(await sink(), committed);
		assert.deepEqual(await otherOperations(), baseline);
		const rows = await ledger();
		assert.equal(rows.length, 8);
		const extra = rows.filter(
			(row: { operation_id: string }) =>
				!original.some(
					(old: { operation_id: string }) =>
						old.operation_id === row.operation_id,
				),
		);
		assert.deepEqual(
			rows.filter((row: unknown) => !extra.includes(row)),
			original,
		);
		assert.equal(extra.length, 2);
		const send = extra.find(
			(row: { operation_id: string }) => row.operation_id === operation,
		);
		const model = extra.find(
			(row: { capability: string }) => row.capability === "compute",
		);
		for (const row of [send, model]) {
			assert.equal(row.task, task);
			assert.equal(row.revision, 2);
			assert.equal(row.person_id, root.personId);
			assert.equal(row.workspace_id, root.workspaceId);
			assert.equal(row.goal_id, root.goalId);
			assert.equal(row.grant_revision, root.grantRevision);
			assert.equal(row.maximum, 1);
			assert.equal(row.invalid, false);
		}
		assert.equal(model.state, "settled");
		assert.equal(model.spent, 1);
		assert.equal(model.held, 0);
		assert.deepEqual(JSON.parse(model.evidence).decision, {
			kind: "answer",
			text: expected,
		});
		assert.equal(send.capability, "notify");
		assert.equal(send.state, state);
		assert.equal(send.spent, state === "settled" ? 0 : null);
		assert.equal(send.held, state === "settled" ? 0 : 1);
		if (state === "settled")
			assert.deepEqual(JSON.parse(JSON.parse(send.evidence).evidence), {
				operation,
				outcome: committed.r.outcome,
			});
		else assert.equal(send.evidence, null);
		const [current] =
			await db`select t.checkpoint->'questions' as questions,c.body#>'{state,approvals}' as approvals,a.version,a.artifact,
 p.allowed,p.reply_execution,p.reply_fence,l.revoked_at
 from commitment_task t join context_checkpoint c on c.task=t.id
 join commitment_artifact a on a.goal=t.goal and a.current and not a.conflict and a.resource='report'
 join delivery_policy p on p.goal=t.goal join identity_link l on l.link_id=p.link where t.id=${task}`;
		assert.equal(current.version, version);
		assert.equal(current.artifact, expected);
		assert(current.questions.includes(`share/2/${base}`));
		assert.deepEqual(current.approvals, [`share/2/${base}`]);
		if (!denied) {
			assert.equal(current.allowed, false);
			assert.equal(current.reply_execution, null);
			assert.equal(current.reply_fence, null);
		}
		if (denied || mode === "withdraw-after" || withdrawn)
			assert(current.revoked_at);
		return {
			spent: rows.reduce(
				(n: number, r: { spent: number | null }) => n + (r.spent ?? 0),
				0,
			),
			held: send.held as number,
		};
	}
	if (mode === "withdraw-after") await withdraw(db);
	await inspect("started");
	assert.deepEqual(await replyProcess(db, root, "recover"), {
		status: "idle",
		lookups: [],
		claims: 0,
	});
	await inspect("started");
	const expired =
		await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second'
 where id=${task} and fence=${dead.fence} and lease_end>clock_timestamp() returning id`;
	assert.equal(expired.length, 1);
	const missing = mode === "unavailable" || !!late;
	const recovered = await replyProcess(
		db,
		root,
		missing ? "unavailable" : "recover",
	);
	assert.deepEqual(recovered, {
		status: missing ? "uncertain" : "complete",
		lookups: [operation],
		claims: 1,
	});
	assert.equal(await goals.wake(root, task, 2, `reply/${version}`), false);
	assert.deepEqual(await replyProcess(db, root, "recover"), {
		status: "idle",
		lookups: [],
		claims: 0,
	});
	const initial = await inspect(missing ? "pending" : "settled");
	withdrawn = mode === "late-withdrawn";
	const history = late
		? await lateReceipt(db, root, task, operation, base, late, inspect)
		: [];
	const usage = history.at(-1) ?? initial;
	return {
		spent: usage.spent,
		held: usage.held,
		...(late ? { initial, history } : {}),
		version,
		artifact: expected,
		attempts: committed.attempts,
		accepted: committed.r.outcome === "accepted" ? 1 : 0,
		status: usage.held ? "pending" : denied ? "denied" : "accepted",
		operation,
	};
}
