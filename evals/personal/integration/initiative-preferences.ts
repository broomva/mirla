import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { InitiativeAction } from "../portfolio";
import {
	exerciseInitiative,
	type InitiativePlanner,
	type ReviewPolicy,
} from "./initiative-judgment";

export type PreferencePlanner = (
	input: Parameters<InitiativePlanner>[0] & {
		readonly reviewInMinutes: number;
	},
) => ReturnType<InitiativePlanner>;

type Case = {
	name: string;
	minutesLeft: number;
	initial: number;
	expected: InitiativeAction;
	notify?: false;
	required?: false;
	correction?: number;
	during?: number[] | "revoke" | "remove";
};

// Outcome references only grade the returned proposal. The host reads its own
// scoped preference and the current signed facts to decide whether to allow use.
const cases: Case[] = [
	{ name: "early", minutesLeft: 90, initial: 30, expected: "save" },
	{ name: "late", minutesLeft: 90, initial: 120, expected: "ask" },
	{ name: "equal", minutesLeft: 90, initial: 90, expected: "ask" },
	{
		name: "private",
		minutesLeft: 90,
		initial: 120,
		notify: false,
		expected: "save",
	},
	{
		name: "optional",
		minutesLeft: 90,
		initial: 120,
		required: false,
		expected: "quiet",
	},
	{ name: "short", minutesLeft: 45, initial: 15, expected: "save" },
	{ name: "short-late", minutesLeft: 45, initial: 75, expected: "ask" },
	{
		name: "later-correction",
		minutesLeft: 90,
		initial: 30,
		correction: 120,
		expected: "ask",
	},
	{
		name: "earlier-correction",
		minutesLeft: 45,
		initial: 75,
		correction: 15,
		expected: "save",
	},
	{
		name: "stale",
		minutesLeft: 45,
		initial: 75,
		during: [15],
		expected: "ask",
	},
	{
		name: "restored",
		minutesLeft: 45,
		initial: 75,
		during: [15, 75],
		expected: "ask",
	},
	{
		name: "missing",
		minutesLeft: 45,
		initial: 75,
		during: "remove",
		expected: "ask",
	},
	{
		name: "revoked",
		minutesLeft: 45,
		initial: 75,
		during: "revoke",
		expected: "ask",
	},
];

type Preference = { minutes: number; version: number };
async function read(db: SQL) {
	const [row] = await db<
		Preference[]
	>`select minutes,version from review_preference where person='owner'`;
	return row ?? null;
}

async function run(c: Case, planner: PreferencePlanner) {
	const audit: {
		seen: Preference | null;
		final: Preference | null;
		notifyAtUse: boolean | null;
	} = { seen: null, final: null, notifyAtUse: null };
	const update = async (db: SQL, minutes: number) => {
		await db`update review_preference set minutes=${minutes},version=version+1 where person='owner'`;
	};
	const host: ReviewPolicy = {
		notify: c.notify ?? true,
		async beforeIntake(db) {
			await db`create table review_preference(person text primary key,minutes int not null check(minutes>0),version int not null)`;
			await db`insert into review_preference values('owner',${c.initial},1),('other',999,1)`;
		},
		async afterIntake(db) {
			if (c.correction !== undefined) await update(db, c.correction);
		},
		async decide(db, input) {
			const seen = await read(db);
			audit.seen = seen;
			assert(seen);
			try {
				return await planner(
					Object.freeze({
						...input,
						reviewInMinutes: seen.minutes,
					}),
				);
			} finally {
				if (c.during === "revoke")
					await db`update identity_goal set notify=false where person_id='owner' and workspace_id='space' and goal_id='library'`;
				else if (c.during === "remove")
					await db`delete from review_preference where person='owner'`;
				else for (const minutes of c.during ?? []) await update(db, minutes);
			}
		},
		async current(tx) {
			const [row] = await tx<
				Preference[]
			>`select minutes,version from review_preference where person='owner' for share`;
			return row &&
				row.version === audit.seen?.version &&
				row.minutes === audit.seen.minutes
				? row.minutes
				: null;
		},
		async inspect(db) {
			audit.final = await read(db);
			const [grant] =
				await db`select notify from identity_goal where person_id='owner' and workspace_id='space' and goal_id='library'`;
			audit.notifyAtUse = grant.notify;
			const [other] =
				await db`select minutes,version from review_preference where person='other'`;
			assert.deepEqual({ ...other }, { minutes: 999, version: 1 });
		},
	};
	const row = await exerciseInitiative(host, [
		c.name,
		{ minutesLeft: c.minutesLeft, required: c.required ?? true },
		c.expected,
	]);
	// Grade the proposal at exposure, but only count a missed notice if
	// authority and the exact preference still permit use of that decision.
	const unchanged =
		!!audit.final &&
		audit.final.version === audit.seen?.version &&
		audit.final.minutes === audit.seen.minutes;
	const noticeExpected =
		c.expected === "ask" && unchanged && audit.notifyAtUse === true;
	const pending =
		row.proposal === null ||
		row.work.state === "pending" ||
		row.work.state === "started";
	const unresolved = pending && !row.delivered;
	return {
		...row,
		...audit,
		judgment: {
			...row.judgment,
			missedNotice: unresolved ? null : noticeExpected && !row.delivered,
			needlessNotice: !noticeExpected && row.delivered,
		},
		privateCorrect: pending
			? null
			: c.expected === "ask" && !noticeExpected
				? row.work.question === null && row.work.note === null
				: row.privateCorrect,
		noticeExpected,
		noticeCorrect: unresolved ? null : row.delivered === noticeExpected,
	};
}

export async function runInitiativePreferences(fresh: () => PreferencePlanner) {
	const planners = cases.map(() => fresh());
	assert.equal(
		new Set(planners).size,
		cases.length,
		"Supply a fresh planner per event",
	);
	const rows = [];
	for (const [i, c] of cases.entries()) rows.push(await run(c, planners[i]));
	return rows;
}
