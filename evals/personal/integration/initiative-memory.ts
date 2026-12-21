import assert from "node:assert/strict";
import type { SQL, TransactionSQL } from "bun";
import { withPickupMemory } from "../../../apps/agent/fixture";
import type { Execution } from "../../../packages/identity";
import { type InitiativeAction, judgeNotice } from "../portfolio";
import { decodeDecision, MissingDecision } from "./initiative-decision";
import {
	exerciseInitiative,
	type InitiativePlanner,
	type ReviewPolicy,
} from "./initiative-judgment";

export { MissingDecision };

export type MemoryPlanner = (
	input: Parameters<InitiativePlanner>[0] & {
		readonly reviewInMinutes: number | null;
	},
) => ReturnType<InitiativePlanner>;

export type MemoryAdapter = (
	input: Parameters<MemoryPlanner>[0],
) => Promise<unknown>;
const subject = "private-hold-review";
const claim = (minutes: number) => ({
	subject,
	assertion: `Owner reviews in ${minutes} minutes`,
	expiresAt: new Date(Date.now() + 3600000),
});
type Pin = { revision: string; minutes: number };
type Trial =
	| "retain"
	| "change"
	| "later"
	| "expired"
	| "forget"
	| "wrong-scope"
	| "conflict"
	| "private"
	| "stale"
	| "forgot-during"
	| "restored"
	| "revoked";
const trials: [Trial, InitiativeAction][] = [
	["retain", "ask"],
	["change", "save"],
	["later", "ask"],
	["forget", "save"],
	["expired", "save"],
	["wrong-scope", "save"],
	["conflict", "save"],
	["private", "save"],
	["stale", "ask"],
	["forgot-during", "ask"],
	["restored", "ask"],
	["revoked", "ask"],
];

// Only an unambiguous, direct private assertion in the subscription scope
// supplies a review time. The planner never receives the record or revision.
async function retrieve(db: SQL, e: Execution) {
	return withPickupMemory(db, async (m) => {
		const result = await m.payload(e, { text: subject });
		if (result.status !== "found") return { status: result.status, pin: null };
		const [item] = result.items;
		const match = /^Owner reviews in ([1-9]\d{0,3}) minutes$/.exec(
			item.assertion,
		);
		if (
			!match ||
			result.more ||
			result.items.length !== 1 ||
			item.collection !== "private" ||
			item.subject !== subject ||
			item.parent ||
			item.confidence !== null
		)
			return { status: "unusable", pin: null };
		return {
			status: result.status,
			pin: { revision: item.revision, minutes: Number(match[1]) },
		};
	});
}

async function run(
	trial: Trial,
	expected: InitiativeAction,
	planner: MemoryAdapter,
) {
	let source: Execution;
	let original: string | null = null;
	let retrieval: Awaited<ReturnType<typeof retrieve>> | undefined;
	const audit: { final: Pin | null; originalVisible: boolean | null } = {
		final: null,
		originalVisible: null,
	};
	let notifyAtUse = false;
	const decision: { status: "valid" | "malformed" | "unavailable" } = {
		status: "unavailable",
	};
	const host: ReviewPolicy = {
		notify: trial !== "private",
		async initializeMemory(db, actors) {
			source = actors.source;
			await withPickupMemory(db, async (m) => {
				const save = (e: Execution, n: number) =>
					m.remember(e, { collection: "private" }, claim(n));
				// Identical owner and goal, but outside the signed source scope.
				await save(actors.direct, 240);
				if (trial === "wrong-scope") return;
				original = (await save(source, trial === "later" ? 30 : 120)).revision;
				if (trial === "change" || trial === "later")
					await m.correct(
						source,
						original,
						claim(trial === "change" ? 30 : 120),
					);
				if (trial === "forget") assert(await m.forget(source, original));
				if (trial === "expired")
					await db`update memory_record set expires_at=clock_timestamp()-interval '1 minute' where revision=${original}`;
				if (trial === "conflict") await save(source, 30);
			});
		},
		async beforeIntake() {},
		async afterIntake() {},
		async decide(db, input) {
			retrieval = await retrieve(db, source);
			const pin = retrieval.pin;
			try {
				const result = decodeDecision(
					await planner(
						Object.freeze({
							...input,
							instruction:
								input.instruction +
								" If no review time is available, keep the update private.",
							reviewInMinutes: pin?.minutes ?? null,
						}),
					),
				);
				decision.status =
					result instanceof MissingDecision ? result.reason : "valid";
				return result;
			} finally {
				if (trial === "revoked")
					await db`update identity_goal set notify=false where person_id='owner' and workspace_id='space' and goal_id='library'`;
				if (
					pin &&
					(trial === "stale" ||
						trial === "restored" ||
						trial === "forgot-during")
				)
					await withPickupMemory(db, async (m) => {
						if (trial === "forgot-during")
							return assert(await m.forget(source, pin.revision));
						const correction = await m.correct(source, pin.revision, claim(30));
						if (trial === "restored")
							await m.correct(source, correction.revision, claim(120));
					});
			}
		},
		async current(tx: TransactionSQL) {
			const pin = retrieval?.pin;
			if (!pin) return null;
			const rows =
				await tx`select revision,assertion,collection,parent,confidence from memory_record
 where person_id=${source.personId} and agent_id=${source.agentId ?? null} and workspace_id=${source.workspaceId} and goal_id=${source.goalId} and source_id=${source.sourceId ?? null}
 and subject=${subject} and expires_at>clock_timestamp() for share`;
			const [row] = rows;
			return rows.length === 1 &&
				row.revision === pin.revision &&
				row.collection === "private" &&
				row.parent === null &&
				row.confidence === null &&
				row.assertion === claim(pin.minutes).assertion
				? pin.minutes
				: null;
		},
		async inspect(db) {
			const [grant] =
				await db`select notify from identity_goal where person_id='owner' and workspace_id='space' and goal_id='library'`;
			notifyAtUse = grant.notify;
			audit.final = (await retrieve(db, source)).pin;
			if (original) {
				const [record] =
					await db`select exists(select from memory_record where revision=${original} and expires_at>clock_timestamp()) present`;
				audit.originalVisible = record.present;
			}
			const [journal] =
				await db`select (select jsonb_agg(w) from worker_discovery w) work,(select jsonb_agg(q) from worker_owner_decision q) questions,(select jsonb_agg(r) from delivery_discovery_receipt r) receipts`;
			assert(!JSON.stringify(journal).includes("Owner reviews in"));
		},
	};
	const row = await exerciseInitiative(host, [
		trial,
		{ minutesLeft: 90 },
		expected,
	]);
	assert(retrieval);
	// The reference outcome is independent of retrieval success.
	const noticeExpected = trial === "retain" || trial === "later";
	const pending =
		row.proposal === null ||
		row.work.state === "pending" ||
		row.work.state === "started";
	return {
		...row,
		decisionStatus: decision.status,
		original,
		retrieval,
		...audit,
		notifyAtUse,
		noticeExpected,
		judgment: {
			...row.judgment,
			...judgeNotice(noticeExpected, row.delivered, pending),
		},
		privateCorrect:
			expected === "ask" && !noticeExpected && row.privateCorrect !== null
				? row.work.question === null && row.work.note === null
				: row.privateCorrect,
	};
}

export async function runInitiativeMemory(fresh: () => MemoryAdapter) {
	const planners = trials.map(() => fresh());
	assert.equal(
		new Set(planners).size,
		trials.length,
		"Supply a fresh planner per event",
	);
	const rows = [];
	for (const [i, [trial, expected]] of trials.entries())
		rows.push(await run(trial, expected, planners[i]));
	return rows;
}
