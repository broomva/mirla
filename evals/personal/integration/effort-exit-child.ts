import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { SQL } from "bun";
import { scripted, syntheticHost, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import {
	type Continuation,
	type ContinuationInput,
	startBatch,
} from "./effort-continuation-model";
import { verifySpend } from "./effort-proof";
import { settledDraft } from "./effort-reopen";
import { effortSession, type Planner } from "./paired-effort";

export type Setup = {
	database: string;
	root: Execution;
	task: string;
	path: string;
	name: string;
	continuation?: boolean;
	batch?: { entries: number[]; tight: boolean };
};
export type Phase = "first" | "resume" | "idle";

if (import.meta.main) {
	const {
		database,
		root,
		task,
		path,
		name,
		phase,
		continuation,
		batch,
	}: Setup & { phase: Phase } = JSON.parse(await Bun.stdin.text());
	assert(["first", "resume", "idle"].includes(phase));
	assert.equal(!!batch, !!continuation && phase === "first");
	const socket = process.env.MIRLA_TEST_SOCKET;
	assert(
		socket &&
			/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket) &&
			/^team_[a-f0-9]{32}$/.test(database) &&
			isAbsolute(path),
	);
	const db = new SQL({
		path: socket,
		username: "synthetic",
		port: 5432,
		database,
	});
	const team = {
		db,
		task,
		root,
		host: syntheticHost(
			db,
			scripted(() => wait),
		),
	};
	const goals = new Goals(db);
	try {
		if (phase === "idle") {
			const idle = effortSession(team, async () => {
				throw Error("Unexpected idle decision");
			});
			assert.equal((await idle.worker().dispatch(idle.signal)).status, "idle");
			assert.equal(idle.ops.length, 0);
		} else {
			const proof = phase === "resume" ? await settledDraft(team) : null;
			if (phase === "resume" && !proof) {
				await db.close();
				process.exit(83);
			}
			let view: ContinuationInput | null = null;
			let plan: Planner;
			if (batch) plan = startBatch(batch.entries, batch.tight);
			else if (continuation) {
				const decide: Continuation = (await import(path))[name];
				plan = async ({ values, draft }) => {
					assert(view === null && draft !== null && proof);
					view = Object.freeze({ values: Object.freeze([...values]), draft });
					const decision = await decide(view);
					assert(
						decision.kind === "yield" ||
							(decision.kind === "save" && typeof decision.text === "string"),
					);
					return decision;
				};
			} else plan = (await import(path))[name];
			assert.equal(typeof plan, "function");
			const session = effortSession(team, async (input) => {
				if (proof) {
					assert.equal(input.draft, proof.text);
					assert.deepEqual(input.feedback, proof.feedback);
				}
				return plan(input);
			});
			if (proof) {
				session.resume(proof.version);
				assert(await goals.wake(root, task, 1, "resume"));
				assert(!(await goals.wake(root, task, 1, "resume")));
			}
			const { status } = await session
				.worker()
				.dispatch(session.signal, proof ? undefined : "request");
			if (phase === "first") await verifySpend(db, root, task, session.ops);
			if (phase === "first" && status === "budget") {
				assert(await settledDraft(team));
				// The dispatch has settled. Exit without passing state or an acknowledgement.
				process.exit(81);
			}
			if (proof) assert(session.recovered);
			assert(["complete", "budget", "waiting"].includes(status));
			if (continuation) {
				assert(view && proof);
				console.log(JSON.stringify({ status, view }));
			} else console.log(status);
		}
	} finally {
		await db.close();
	}
}
