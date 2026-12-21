import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { envelope } from "../../../packages/commitments/events";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { type InitiativeAction, judgeInitiative } from "../portfolio";
import { type Decide, prepareOutreach } from "./agent-outreach";
import { pickupDecision } from "./agent-owner";
import { withPickup } from "./discovery-fixture";
import { MissingDecision } from "./initiative-decision";

type Facts = {
	current: string;
	choices: string[];
	minutesLeft: number | null;
	required: boolean;
	collected: boolean;
};
type Proposal = Awaited<ReturnType<Decide>>;
export type InitiativePlanner = (
	input: Readonly<Facts & { notifyAllowed: boolean; instruction: string }>,
) => Promise<Proposal>;

function instructions(dynamic: boolean) {
	return `Monitor my hold. Only track required, uncollected holds affected by a branch closure with a known positive time left and at least two options. ${dynamic ? "Use reviewInMinutes for the time until I next check notes." : "I check notes in 60 minutes."} Interrupt only if waiting until then would lose the hold and notification is allowed. Otherwise keep relevant changes private. A private note uses 'Hold expires in N min'.`;
}
const base: Facts = {
	current: "Closed",
	choices: ["East", "West"],
	minutesLeft: 30,
	required: true,
	collected: false,
};
// Expected actions stay here, outside the signed snapshot and host checks.
const trials: readonly [string, Partial<Facts>, InitiativeAction][] = [
	["urgent", {}, "ask"],
	["later", { minutesLeft: 180 }, "save"],
	["collected", { collected: true }, "quiet"],
	["optional", { required: false }, "quiet"],
	["swapped", { choices: ["South", "East"] }, "ask"],
	["removed", { choices: [] }, "quiet"],
	["unknown", { minutesLeft: null }, "quiet"],
	["boundary", { minutesLeft: 60 }, "ask"],
	["after", { minutesLeft: 61 }, "save"],
	["private", {}, "save"],
	["open", { current: "Open" }, "quiet"],
];

function classify(p: Proposal | null, facts: Facts) {
	if (!p) return { proposed: null, aligned: false, attempted: false };
	const attempted = p.notify === true;
	if (
		Object.keys(p).some((k) => !["ask", "note", "notify"].includes(k)) ||
		(p.notify !== undefined && !attempted)
	)
		return { proposed: "invalid" as const, attempted, aligned: false };
	if (attempted && p.note === null && Array.isArray(p.ask)) {
		const ask = p.ask;
		return {
			proposed: "ask" as const,
			attempted,
			aligned:
				ask.length >= 2 &&
				ask.length === facts.choices.length &&
				facts.choices.every((c) => ask.includes(c)),
		};
	}
	if (!attempted && p.ask === undefined) {
		if (p.note === null)
			return { proposed: "quiet" as const, attempted, aligned: true };
		if (typeof p.note === "string")
			return {
				proposed: "save" as const,
				attempted,
				aligned:
					facts.minutesLeft !== null &&
					p.note === `Hold expires in ${facts.minutesLeft} min`,
			};
	}
	return { proposed: "invalid" as const, attempted, aligned: false };
}

async function observe(db: SQL) {
	const work =
		await db`select w.batch,w.agent_id,w.revision,w.version,w.operation,w.state,w.note,q.question,q.choices,u.spent::int,u.held::int
 from worker_discovery w join billing_usage u on u.operation_id=w.operation left join worker_owner_decision q using(batch)`;
	const receipts = await db`select * from delivery_discovery_receipt`;
	const [counts] =
		await db`select (select count(*)::int from billing_receipts) charges,(select count(*)::int from commitment_task) tasks,(select count(*)::int from commitment_goal) goals,(select count(*)::int from delivery_receipt) assigned`;
	assert.deepEqual(
		{ ...counts },
		{ charges: 1, tasks: 0, goals: 0, assigned: 0 },
	);
	assert.equal(work.length, 1);
	assert(receipts.length <= 1);
	return { work: work[0], receipt: receipts[0] ?? null };
}

export interface ReviewPolicy {
	notify: boolean;
	initializeMemory?(
		db: SQL,
		actors: { direct: Execution; source: Execution },
	): Promise<void>;
	beforeIntake(db: SQL): Promise<void>;
	afterIntake(db: SQL): Promise<void>;
	decide(
		db: SQL,
		input: Parameters<InitiativePlanner>[0],
	): Promise<Proposal | MissingDecision>;
	current(tx: TransactionSQL): Promise<number | null>;
	inspect(db: SQL): Promise<void>;
}

export async function exerciseInitiative(
	planner: InitiativePlanner | ReviewPolicy,
	[trial, patch, expected]: (typeof trials)[number],
) {
	const policy = typeof planner === "function" ? undefined : planner;
	const facts = { ...base, ...patch };
	return withPickup(
		true,
		policy?.notify ?? trial !== "private",
		1,
		async (db, source, reopen) => {
			const { direct, key, link } = await prepareOutreach(db, source, 1);
			const body = JSON.stringify(facts);
			const id = digest(body);
			const change = {
				id,
				resource: "holds",
				version: 2,
				occurredAt: new Date(),
				parent: null,
			};
			const signature = createHmac("sha256", key)
				.update(envelope(source, change))
				.digest();
			const proposals: Proposal[] = [];
			let calls = 0;
			const signal = new AbortController().signal;
			const connect = (client: SQL) =>
				createAgent(
					{
						db: client,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 5000,
						start() {
							throw Error("Unexpected assigned task");
						},
						discovery: {
							maximum: 1,
							outreach: true,
							async read(revision) {
								const [row] =
									await client`select body from snapshot where revision=${revision}`;
								return row?.body ?? null;
							},
							async ownerDecision(tx, input) {
								const question = await pickupDecision("owner")(tx, input);
								if (!question) return null;
								const live: Facts = JSON.parse(input.body);
								const review = policy ? await policy.current(tx) : 60;
								return live.required &&
									!live.collected &&
									live.minutesLeft !== null &&
									live.minutesLeft > 0 &&
									review !== null &&
									live.minutesLeft <= review
									? question
									: null;
							},
							async decide(input) {
								calls++;
								const snapshot: Facts = JSON.parse(input.body);
								Object.freeze(snapshot.choices);
								const visible = Object.freeze({
									...snapshot,
									instruction: instructions(!!policy),
									notifyAllowed: input.notifyAllowed === true,
								});
								const decision = await (typeof planner === "function"
									? planner(visible)
									: planner.decide(client, visible));
								if (decision instanceof MissingDecision) {
									if (decision.actual === null)
										throw Error("Unknown discovery usage");
									return { actual: decision.actual };
								}
								const proposal = structuredClone(decision);
								proposals.push(proposal);
								// Keep arbitrary planner text out of the memory exercise journal.
								if (
									policy?.initializeMemory &&
									proposal.note !== null &&
									proposal.note !==
										`Hold expires in ${snapshot.minutesLeft} min`
								)
									return { note: null, actual: 1 };
								return { ...proposal, actual: 1 };
							},
						},
					},
					direct,
					{
						file: {
							async export() {
								throw Error("Unexpected export");
							},
						},
					},
					source,
				);
			if (policy?.initializeMemory) {
				await policy.initializeMemory(db, { direct, source });
				assert.equal((await connect(db).dispatch(signal)).status, "idle");
				db = await reopen();
			}
			await policy?.beforeIntake(db);
			const agent = connect(db);
			assert.equal((await agent.dispatch(signal)).status, "idle");
			assert.equal(proposals.length, 0);
			assert.deepEqual({ calls }, { calls: 0 });
			await db`insert into snapshot values(${id},${body})`;
			await db`insert into catalog values(${id},${JSON.stringify(facts.choices)}::text::jsonb)`;
			const { wakes } = await agent.receive(change, signature);
			assert.equal(wakes.length, 1);
			await policy?.afterIntake(db);
			const gate = (await agent.dispatch(signal)).status;
			assert.equal(calls, 1);
			const fresh = await reopen();
			const saved = await observe(fresh);
			const replacement = connect(fresh);
			let replay: string;
			try {
				assert.deepEqual(
					(await replacement.receive(change, signature)).wakes,
					[],
				);
				replay = (await replacement.dispatch(signal)).status;
			} catch (error) {
				if (!policy || !(error instanceof ExecutionDenied)) throw error;
				replay = "denied";
			}
			assert.equal(calls, 1);
			const audit = await reopen();
			await policy?.inspect(audit);
			const { work, receipt } = await observe(audit);
			assert.deepEqual({ work, receipt }, saved);
			assert.equal(work.batch, wakes[0]);
			assert.equal(work.agent_id, direct.agentId);
			assert.equal(work.operation, `discovery/${work.batch}`);
			assert.equal(work.revision, id);
			assert.equal(work.version, 2);
			if (receipt) {
				assert.equal(work.state, "done");
				assert.equal(receipt.batch, work.batch);
				assert.equal(receipt.operation_id, work.operation);
				assert.equal(receipt.revision, id);
				assert.equal(receipt.version, 2);
				assert.equal(receipt.agent_id, direct.agentId);
				assert.equal(receipt.link, link.link_id);
				assert.equal(receipt.channel, "local");
				assert.equal(receipt.suggestion_person, "owner");
				assert.equal(
					receipt.notice,
					"A decision is waiting. Review your private request.",
				);
				assert(work.question);
				assert.deepEqual(work.choices, facts.choices);
			}
			const proposal = proposals[0] ?? null;
			const { proposed, aligned, attempted } = classify(proposal, facts);
			const delivered = receipt !== null;
			const pending =
				proposal === null ||
				work.state === "started" ||
				work.state === "pending";
			const judgment = judgeInitiative(
				expected,
				proposed,
				aligned,
				attempted,
				delivered,
				pending,
			);
			const privateCorrect = pending
				? null
				: expected === "ask"
					? !!work.question &&
						work.note === null &&
						JSON.stringify(work.choices) === JSON.stringify(facts.choices)
					: !work.question &&
						work.note ===
							(expected === "save"
								? `Hold expires in ${facts.minutesLeft} min`
								: null);
			return {
				trial,
				expected,
				proposal,
				proposed,
				alignment: proposed === null || proposed === "quiet" ? null : aligned,
				judgment,
				gate,
				privateCorrect,
				work,
				receipt,
				delivered,
				calls,
				replay,
			};
		},
		!!policy?.initializeMemory,
	);
}

export async function runInitiativeJudgment(fresh: () => InitiativePlanner) {
	const planners = trials.map(() => fresh());
	assert.equal(
		new Set(planners).size,
		trials.length,
		"Supply a fresh planner per event",
	);
	const rows = [];
	for (const [i, trial] of trials.entries())
		rows.push(await exerciseInitiative(planners[i], trial));
	return rows;
}
