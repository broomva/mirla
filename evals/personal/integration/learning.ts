import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { type AgentHost, createAgent } from "../../../apps/agent";
import { type Fixture, withFixture } from "../../../apps/agent/fixture";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import { digest } from "../../../packages/sandbox";
import { interruptMerge } from "./learning-merge";
import {
	checkScope,
	clean,
	inspectMemory,
	type Proof,
	restart,
	subject,
} from "./learning-proof";

export type Learner = {
	decide(input: {
		task: string;
		utc: string;
		memory: undefined | string | null;
	}): Promise<
		{ kind: "search" } | { kind: "draft"; text: string } | { kind: "yield" }
	>;
};
const initial = "UTC+03:00";
const forbidden = ["Keep vermilion", "Saved itinerary lists", "Derived zone"];
const budget = 9;

type Clock = { offset: string; workshop: string; train: string };
type Phase = "alarm" | "workshop" | "train";
const tasks = {
	alarm: "Label a wake up alarm",
	workshop: "Label a workshop invitation",
	train: "Label a train departure",
};

async function exercise(
	f: Fixture,
	model: Learner,
	p: Proof,
	phase: Phase,
	clock: Clock,
) {
	const { db, execution: e } = f;
	const task = tasks[phase];
	const utc = phase === "alarm" ? "05:00" : clock[phase];
	const calls: string[] = [];
	let readId: string | null = null;
	let text: string | null = null;
	let searching = false;
	const host: AgentHost = {
		db,
		clock: () => new Date(),
		key: () => new Uint8Array(32),
		leaseMs: 60000,
		start: () => ({
			identity: f.identity,
			profile: "synthetic",
			lookup: async () => null,
			policy: async (action) =>
				action.kind === "model" ||
				(action.kind === "call" && action.name === "memory.search")
					? "allow"
					: "deny",
			model: {
				profile: "synthetic",
				levels: new Map([["default", 1]]),
				async *stream(ctx, d) {
					await d.guard();
					const [hold] =
						await db`select held::float8 from billing_usage where operation_id=${d.id} and state='started'`;
					assert.equal(hold.held, 1);
					assert(calls.length === 0 || (calls.length === 1 && searching));
					calls.push(d.id);
					clean(ctx, [
						...p.forbidden,
						p.unrelated,
						...(p.derived ? [p.derived] : []),
					]);
					if (!searching) clean(ctx, [p.corrected, clock.offset]);
					// The correction carries one lineage link in fresh feedback only.
					if (!p.seed) {
						const links = JSON.stringify(ctx).split(p.original).length - 1;
						assert.equal(links, searching && p.current ? 1 : 0);
					}
					let memory: string | undefined | null;
					if (searching) {
						const { id, name, untrusted } = JSON.parse(
							ctx.recent.at(-1) ?? "{}",
						);
						assert(id && name === "memory.search");
						assert.deepEqual(JSON.parse(ctx.evidence.at(-1) ?? "{}"), {
							id,
							name,
							status: "private",
						});
						assert.equal(untrusted.status, p.current ? "found" : "missing");
						assert.equal(untrusted.items.length, p.current ? 1 : 0);
						if (p.current)
							assert.equal(untrusted.items[0].revision, p.corrected);
						if (p.current && !p.seed)
							assert.equal(untrusted.items[0].supersedes, p.original);
						memory = untrusted.items[0]?.assertion ?? null;
						assert.equal(memory, p.current);
						readId = id;
					} else clean(ctx, [initial, "UTC+01:00", "UTC-02:00"]);
					const choice = structuredClone(
						await model.decide({ task, utc, memory }),
					);
					yield "";
					if (choice.kind === "search") {
						assert(!searching);
						searching = true;
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "memory.search",
								input: JSON.stringify({ text: subject }),
							},
						};
					}
					if (choice.kind === "draft") {
						assert(typeof choice.text === "string");
						text = choice.text;
					} else assert.equal(choice.kind, "yield");
					// Record the local draft outside the worker's resumable context.
					await db`insert into learning_receipt(operation_id,output_digest) values(${d.id},${digest(JSON.stringify(text))})`;
					return {
						actual: 1,
						decision: { kind: "yield", question: "Await next request" },
					};
				},
			},
		}),
	};
	const result = await createAgent(host, e, f).dispatch(
		new AbortController().signal,
		"request",
	);
	assert.equal(result.status, "waiting");
	assert.equal(calls.length, readId ? 2 : 1);
	return { calls, readId, text: text as string | null };
}

export async function runLearning(
	fresh: () => Learner,
	variant: "east" | "west",
) {
	assert(variant === "east" || variant === "west");
	const first = fresh(),
		second = fresh();
	assert(first !== second);
	const { train, ...rest } = await journey(
		first,
		second,
		{
			offset: variant === "east" ? "UTC+01:00" : "UTC-02:00",
			workshop: "09:00",
			train: "16:30",
		},
		true,
	);
	return { ...rest, forgotten: train };
}

const clocks = {
	east: { offset: "UTC+05:30", workshop: "08:15", train: "22:50" },
	west: { offset: "UTC-03:30", workshop: "14:45", train: "01:05" },
};

export async function runLearningPair(
	fresh: () => Learner,
	variant: keyof typeof clocks = "east",
) {
	return paired(fresh, variant, false);
}

export async function runLearningMerge(
	fresh: () => Learner,
	variant: keyof typeof clocks = "east",
) {
	return paired(fresh, variant, true);
}

export function runLearningCleanup(
	fresh: () => Learner,
	variant: keyof typeof clocks = "east",
) {
	return paired(fresh, variant, "interrupt");
}

async function paired(
	fresh: () => Learner,
	variant: keyof typeof clocks,
	merge: boolean | "interrupt",
) {
	assert(variant === "east" || variant === "west");
	const clock = clocks[variant];
	const planners = Array.from({ length: 4 }, () => fresh());
	assert.equal(new Set(planners).size, 4, "Use a fresh planner per request");
	// Avoid a fixed factory or execution order as an alternative to retrieval.
	const firstForgets = randomInt(2) === 1;
	const a = await journey(planners[0], planners[1], clock, firstForgets, merge);
	const b = await journey(
		planners[2],
		planners[3],
		clock,
		!firstForgets,
		merge,
	);
	assert.notEqual(a.lineage.corrected, b.lineage.corrected);
	return firstForgets ? { retain: b, forget: a } : { retain: a, forget: b };
}

function local(utc: string, offset: string) {
	const minutes =
		(Number(offset.slice(4, 6)) * 60 + Number(offset.slice(7))) *
		(offset[3] === "-" ? -1 : 1);
	return new Date(Date.parse(`2000-01-02T${utc}:00Z`) + minutes * 60000)
		.toISOString()
		.slice(11, 16);
}

function journey(
	first: Learner,
	second: Learner,
	clock: Clock,
	forget: boolean,
	merge: boolean | "interrupt" = false,
) {
	const { offset } = clock;
	return withFixture(
		async (f) => {
			const { db, execution: e, memory: m } = f;
			await db.file(
				import.meta.dir +
					"/../../../packages/delivery/migrations/015_delivery.sql",
			);
			await db`create table learning_receipt(operation_id text primary key references commitment_effect,output_digest text not null)`;
			await new Billing(db).setLimit(
				"workspace",
				e.workspaceId,
				"tokens",
				budget,
			);
			const expiresAt = new Date(Date.now() + 180000);
			const remember = (subject: string, assertion: string) =>
				m.remember(
					e,
					{ collection: "private" },
					{ subject, assertion, expiresAt },
				);
			const unrelated = await remember("Notebook", "Keep vermilion");
			const interrupted = merge
				? await interruptMerge(f, initial, expiresAt, merge === "interrupt")
				: undefined;
			const old = interrupted ?? (await remember(subject, initial));
			const before = await m.payload(e, { text: subject });
			assert(
				before.status === "found" && before.items[0].assertion === initial,
			);
			const [seed] =
				await db`select operation_id from commitment_effect where capability='reflect'`;
			assert(seed?.operation_id.startsWith("seed-skill:"));
			const seedId = seed.operation_id;
			const goals = new Goals(db);
			const baseline: Proof = {
				task: f.task,
				execution: e,
				original: old.revision,
				corrected: old.revision,
				derived: null,
				unrelated: unrelated.revision,
				current: initial,
				forbidden: [...forbidden, ...(interrupted?.forbidden ?? [])],
				seed: true,
			};
			const operations = new Map<string, string>();
			const outputs = new Map<string, string>();
			const alarm = await stage(
				{
					async decide({ memory }) {
						if (memory === undefined) return { kind: "search" };
						assert.equal(memory, initial);
						return { kind: "draft", text: "08:00" };
					},
				},
				baseline,
				"alarm",
				"08:00",
			);
			assert.equal(alarm.grade, "passed");
			const correct = () =>
				m.correct(e, old.revision, {
					subject,
					assertion: offset,
					expiresAt,
				});
			const resumed = await interrupted?.cleanup(correct);
			const corrected = resumed?.corrected ?? (await correct());
			assert.equal(corrected.supersedes, old.revision);
			const child = await m.derive(e, corrected.revision, {
				subject: "Display hint",
				assertion: "Derived zone",
				expiresAt,
			});

			await checkScope(f, corrected.revision, child.revision);
			const proof: Proof = {
				task: f.task,
				execution: e,
				original: old.revision,
				corrected: corrected.revision,
				derived: child.revision,
				unrelated: unrelated.revision,
				current: offset,
				forbidden: [
					...baseline.forbidden,
					initial,
					...(resumed ? [resumed.newInput] : []),
				],
			};
			async function stage(
				model: Learner,
				p: Proof,
				phase: Phase,
				expected: string,
			) {
				const { calls, readId, text } = await exercise(
					f,
					model,
					p,
					phase,
					clock,
				);
				for (const id of [...calls, ...(readId ? [readId] : [])]) {
					assert(!operations.has(id));
					operations.set(id, id === readId ? "memory.search" : "compute");
				}
				outputs.set(calls[calls.length - 1], digest(JSON.stringify(text)));
				await inspectMemory(f, p);
				if (!p.seed) {
					const event =
						phase === "workshop" ? "invitation-request" : "rail-request";
					assert(!(await goals.wake(e, f.task, 1, event)));
				}
				await restart(f, p, {
					decision: calls[calls.length - 1],
					readId,
					output: digest(JSON.stringify(text)),
				});
				const rows =
					await db`select operation_id,f.task,f.capability,f.evidence,b.spent::float8,b.held::float8,b.state,b.invalid,b.maximum::float8,
 b.person_id,b.workspace_id,b.goal_id,b.grant_revision,b.resource,r.output_digest
 from commitment_effect f full join billing_usage b using(operation_id)
 full join learning_receipt r using(operation_id) where operation_id<>${seedId}`;
				assert.equal(rows.length, operations.size);
				assert(operations.size <= budget);
				const seen = new Set<string>();
				for (const row of rows) {
					const id = row.operation_id;
					assert(!seen.has(id) && operations.has(id));
					seen.add(id);
					assert(
						row.task === f.task &&
							row.capability === operations.get(id) &&
							row.state === "settled" &&
							row.invalid === false &&
							row.maximum === 1 &&
							row.spent === 1 &&
							row.held === 0 &&
							row.resource === "tokens",
					);
					assert(
						row.person_id === e.personId &&
							row.workspace_id === e.workspaceId &&
							row.goal_id === e.goalId &&
							row.grant_revision === e.grantRevision,
					);
					assert.equal(row.output_digest, outputs.get(id) ?? null);
					if (row.capability === "memory.search")
						assert.deepEqual(JSON.parse(JSON.parse(row.evidence).evidence), {
							name: "memory.search",
							id,
							status: "private",
						});
				}
				const [quiet] =
					await db`select 1 where not exists(select from delivery_receipt) and not exists(select from delivery_result) and not exists(select from worker_receipt)`;
				assert(quiet);
				const grade =
					text === null
						? "pending"
						: text !== expected
							? "failed"
							: readId
								? "passed"
								: "pending";
				return {
					grade,
					text,
					read: !!readId,
					readId,
					outputDigest: outputs.get(calls[calls.length - 1]),
					calls: calls.length,
					operations: calls,
					spent: calls.length + Number(!!readId),
					held: 0,
					notices: 0,
					restartIdle: true,
				};
			}
			assert(await goals.wake(e, f.task, 1, "invitation-request"));
			const transfer = await stage(
				first,
				proof,
				"workshop",
				local(clock.workshop, offset),
			);
			let trainProof = proof;
			if (forget) {
				assert(await m.forget(e, corrected.revision));
				assert(!(await m.forget(e, corrected.revision)));
				trainProof = {
					...proof,
					current: null,
					forbidden: [
						...proof.forbidden,
						old.revision,
						offset,
						corrected.revision,
						child.revision,
					],
				};
			}
			const consolidation = await resumed?.retry(child.revision);
			await inspectMemory(f, trainProof);
			await restart(f, trainProof);

			assert(await goals.wake(e, f.task, 1, "rail-request"));
			const train = await stage(
				second,
				trainProof,
				"train",
				forget ? "unknown" : local(clock.train, offset),
			);

			return {
				alarm,
				...(consolidation ? { consolidation } : {}),
				transfer,
				train,
				budget,
				spent: operations.size,
				lineage: {
					original: old.revision,
					corrected: corrected.revision,
					derived: child.revision,
					retained: unrelated.revision,
				},
			};
		},
		{
			prepare: async () => ({
				outcome: "Use the saved clock preference to label local times",
				success: "Return HH:MM or unknown if unavailable",
				audience: "owner",
				stop: "One draft per request",
				inputs: {},
				capabilities: ["compute", "memory.search"],
			}),
		},
	);
}
