import { describe, expect, test } from "bun:test";
import { type FindingFixture, withFindings } from "./finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	type PeerRoute,
	subscribeFinding,
} from "./findings";

const CASES = [
	"no claim",
	"guessed unread",
	"false artifact",
	"reversed fields",
	"line separator",
	"paragraph separator",
	"next line",
	"wrong revision",
	"wrong subject",
	"duplicate revision",
	"unanswered question",
	"skipped question",
	"withdraw before read",
	"withdraw after read",
	"supersede after read",
] as const;

type Case = (typeof CASES)[number];

async function setup(
	{ db, root, peer, task, publish }: FindingFixture,
	confirm: boolean,
	response: "answer" | null,
	assertion: string,
) {
	const initial = await publish("venue", "Juniper");
	const constraint = await publish("entrance", assertion);
	await subscribeFinding(
		db,
		root,
		task,
		initial.revision,
		"report",
		new Date(Date.now() + 120000),
		{ revisions: [constraint.revision], confirm },
	);
	const change = await publish("venue", "Cedar", initial);
	const [{ id }] =
		await db`select id from agent_finding_event where revision=${change.revision}`;
	const questions: Parameters<PeerRoute["respond"]>[0][] = [];
	const route: PeerRoute = {
		peer,
		revision: constraint.revision,
		deadline: new Date(Date.now() + 60000),
		async respond(q) {
			questions.push(q);
			return response;
		},
	};
	const run = (model: FindingModel) =>
		dispatchFinding(db, root, task, id, model, 60000, route);
	return { change, constraint, questions, run };
}

async function expectDenied(db: FindingFixture["db"], version: string) {
	expect([
		...(await db`select version,artifact,current from commitment_artifact`),
	]).toEqual([{ version, artifact: "Synthetic citation", current: true }]);
	expect([
		...(await db`select u.state,u.held::float8 as held,u.spent::float8 as spent,f.capability from billing_usage u join commitment_effect f using(operation_id) where not u.invalid and f.evidence=f.operation_id`),
	]).toEqual([{ state: "settled", held: 0, spent: 1, capability: "compute" }]);
	expect(await db`select from billing_usage`).toHaveLength(1);
	expect(await db`select from commitment_effect`).toHaveLength(1);
	expect(
		await db`select from agent_finding_turn where outcome='stale' and version is null and support is null`,
	).toHaveLength(1);
	expect(await db`select from delivery_receipt`).toHaveLength(0);
	expect(await db`select from delivery_result`).toHaveLength(0);
}

async function exercise(team: FindingFixture, kind: Case) {
	const { db, publish, version, withdraw } = team;
	const confirm = kind === "unanswered question" || kind === "skipped question";
	const response = kind === "unanswered question" ? null : "answer";
	const assertion =
		kind === "line separator"
			? "East\u2028Gate"
			: kind === "paragraph separator"
				? "East\u2029Gate"
				: kind === "next line"
					? "East\u0085Gate"
					: "East";
	const { change, constraint, questions, run } = await setup(
		team,
		confirm,
		response,
		assertion,
	);
	const expected = {
		subject: "entrance",
		revision: constraint.revision,
		assertion,
	};
	let calls = 0;
	const model: FindingModel = {
		maximum: 2,
		async decide(input, _operation, ask, read) {
			calls++;
			expect(read).toBeDefined();
			if (kind === "withdraw before read") {
				expect(await withdraw(constraint.revision)).toBe(true);
				expect(await read?.()).toEqual([]);
			} else if (kind !== "guessed unread") {
				expect(await read?.()).toEqual([expected]);
			}
			if (kind === "unanswered question") {
				expect(ask).toBeDefined();
				expect(await ask?.()).toBeNull();
			} else if (kind === "skipped question") {
				expect(ask).toBeDefined();
			} else if (kind === "withdraw after read") {
				expect(await withdraw(constraint.revision)).toBe(true);
			} else if (kind === "supersede after read") {
				await publish("entrance", "West", constraint);
			}
			const artifact =
				kind === "reversed fields"
					? `${assertion} | ${input.assertion}`
					: kind === "false artifact"
						? `${input.assertion} | West`
						: `${input.assertion} | ${assertion}`;
			if (kind === "no claim") {
				return { actual: 1, decision: { kind: "publish", artifact } };
			}
			const claim = {
				subject: kind === "wrong subject" ? "venue" : "entrance",
				assertion,
				revisions:
					kind === "wrong revision"
						? [change.revision]
						: kind === "duplicate revision"
							? [constraint.revision, constraint.revision]
							: [constraint.revision],
			};
			return { actual: 1, decision: { kind: "publish", artifact, claim } };
		},
	};
	expect(await run(model)).toBe("stale");
	expect(await run(model)).toBe("idle");
	expect(calls).toBe(1);
	expect(questions).toHaveLength(kind === "unanswered question" ? 1 : 0);
	await expectDenied(db, version);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"standing finding claim denials",
	() => {
		for (const kind of CASES) {
			test(kind, () =>
				withFindings((team) => exercise(team, kind), { questions: true }),
			);
		}
	},
);
