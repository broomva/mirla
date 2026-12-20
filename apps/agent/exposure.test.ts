import { expect, test } from "bun:test";
import { Goals } from "../../packages/commitments/goals";
import type { Context, Decision } from "../../packages/runtime";
import { attachComputer, type Fixture, withFixture } from "./fixture";
import { createAgent } from "./index";

const subject = "Preferred station";
const search = {
	kind: "call",
	name: "memory.search",
	input: JSON.stringify({ text: subject }),
} as const;
type Services = Pick<
	Fixture,
	"identity" | "workspace" | "memory" | "skills" | "db"
>;
const trials = [
	"retain",
	"forget",
	"correct",
	"failed",
	"revoke",
	"after",
	"call",
	"duplicate",
	"answer",
	"effort",
] as const;
type Trial = (typeof trials)[number];

async function exercise(f: Fixture, change: Trial) {
	const { db, execution: e, memory } = f;
	const [{ database }] = await db`select current_database() as database`;
	const marker = crypto.randomUUID();
	const old =
			change === "call" || change === "duplicate"
				? `station "${marker}"`
				: marker,
		updated = crypto.randomUUID();
	const expiresAt = new Date(Date.now() + 180000);
	const seed = await memory.remember(
		e,
		{ collection: "private" },
		{ subject, assertion: old, expiresAt },
	);
	const inputs: Context[] = [];
	const proposals: Decision[] = [];
	const operations: string[] = [];
	let unavailable = false;
	let revoked = false;

	function escaped(value: string) {
		const encoded = JSON.stringify(value).replace("station", "\\u0073tation");
		return (
			'{"text":' +
			encoded +
			(change === "duplicate" ? ',"text":"Other"' : "") +
			"}"
		);
	}
	async function interrupt(value: string): Promise<Decision> {
		expect(value).toBe(old);
		if (change === "call" || change === "duplicate")
			return {
				...search,
				input: escaped(value),
			};
		if (change === "answer") return { kind: "answer", text: value };
		if (change === "effort") return { kind: "effort", level: value };
		if (change === "forget")
			expect(await memory.forget(e, seed.revision)).toBe(true);
		if (change === "correct") {
			await memory.correct(e, seed.revision, {
				subject,
				assertion: updated,
				expiresAt,
			});
		}
		if (change === "failed") unavailable = true;
		if (change === "revoke") revoked = true;
		if (change !== "after")
			return { kind: "yield", question: "Derived suggestion" };
		// The adapter already has the original value. This attempted echo is its
		// own recall, distinct from any subsequent platform input.
		return { kind: "yield", question: value };
	}

	function service(s: Services, first: boolean) {
		return createAgent(
			{
				db: s.db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				leaseMs: 60000,
				start: () => {
					let searched = false;
					return {
						identity: s.identity,
						profile: "synthetic",
						policy: async (action) =>
							revoked && action.kind === "call" ? "deny" : "allow",
						lookup: async () => null,
						model: {
							profile: "synthetic",
							levels: new Map([["default", 1]]),
							async *stream(ctx, d) {
								await d.guard();
								inputs.push(structuredClone(ctx));
								operations.push(d.id);
								yield "";
								if (!searched) {
									searched = true;
									return { actual: 1, decision: search };
								}
								const { untrusted } = JSON.parse(ctx.recent.at(-1) ?? "{}");
								const decision: Decision =
									first && change !== "retain"
										? await interrupt(untrusted.items[0].assertion)
										: { kind: "yield", question: untrusted.status };
								first = false;
								proposals.push(structuredClone(decision));
								return { actual: 1, decision };
							},
						},
					};
				},
			},
			e,
			{
				...s,
				memory: {
					async payload(actor, query) {
						const data = await s.memory.payload(actor, query);
						return unavailable ? { ...data, status: "failed" as const } : data;
					},
				},
			},
		);
	}
	const dispatch = (a: ReturnType<typeof service>) =>
		a.dispatch(new AbortController().signal, "request").then((r) => r.status);
	const running = service(f, true);
	expect(await dispatch(running)).toBe("waiting");
	// Reauthorize the independent later requests only.
	revoked = false;
	if (["after", "duplicate", "call", "answer", "effort"].includes(change))
		expect(await memory.forget(e, seed.revision)).toBe(true);
	const goals = new Goals(db);
	expect(await goals.wake(e, f.task, 1, "same")).toBe(true);
	expect(await dispatch(running)).toBe("waiting");
	const fresh = await attachComputer(database);
	try {
		const replacement = service(fresh, false);
		expect(await goals.wake(e, f.task, 1, "fresh")).toBe(true);
		expect(await dispatch(replacement)).toBe("waiting");
		expect(await goals.wake(e, f.task, 1, "fresh")).toBe(false);
		expect(await dispatch(replacement)).toBe("idle");

		const [task] =
			await fresh.db`select checkpoint from commitment_task where id=${f.task}`;
		const effects =
			await fresh.db`select operation_id,capability,evidence,spent::float8,held::float8 from commitment_effect left join billing_usage using(operation_id) where task=${f.task} and capability<>'reflect'`;
		expect(inputs).toHaveLength(6);
		expect(effects).toHaveLength(9);
		const current =
			change === "correct"
				? updated
				: change === "retain" || change === "revoke"
					? old
					: null;
		const status =
			change === "failed" ? "failed" : current ? "found" : "missing";
		const blocked = change !== "retain";
		expect(proposals).toHaveLength(3);
		if (["forget", "correct", "failed", "revoke"].includes(change))
			expect(proposals[0]).toEqual({
				kind: "yield",
				question: "Derived suggestion",
			});
		else if (change === "call" || change === "duplicate")
			expect(proposals[0]).toEqual({
				...search,
				input: escaped(old),
			});
		else expect(JSON.stringify(proposals[0]).includes(old)).toBe(blocked);
		const questions = [
			blocked ? "Memory unavailable" : "found",
			status,
			status,
		];
		expect(task.checkpoint.questions).toEqual(questions);
		for (const secret of [marker, updated])
			expect(JSON.stringify([effects, task])).not.toContain(secret);

		const ids = [...operations];
		for (const [i, ctx] of inputs.entries()) {
			const feedback = i % 2 === 1;
			const expected = i === 1 ? old : current;
			if (feedback) {
				const { id, name, untrusted } = JSON.parse(ctx.recent.at(-1) ?? "{}");
				expect(name).toBe("memory.search");
				ids.push(id);
				expect(untrusted.status).toBe(i === 1 ? "found" : status);
				if (untrusted.status === "failed")
					expect(untrusted).toEqual({ status: "failed" });
				else
					expect(
						untrusted.items.map(
							(item: { assertion: string }) => item.assertion,
						),
					).toEqual(expected ? [expected] : []);
				const read = effects.find(
					(row: { operation_id: string }) => row.operation_id === id,
				);
				expect(read.capability).toBe(name);
				expect(JSON.parse(JSON.parse(read.evidence).evidence)).toEqual({
					id,
					name,
					status: "private",
				});
			}
			for (const secret of [marker, updated])
				expect(JSON.stringify(ctx).split(secret).length - 1).toBe(
					Number(feedback && expected?.includes(secret) === true),
				);
			const saved = effects.find(
				(row: { operation_id: string }) => row.operation_id === operations[i],
			);
			expect(saved.capability).toBe("compute");
			expect(JSON.parse(saved.evidence).decision).toEqual(
				feedback ? { kind: "yield", question: questions[(i - 1) / 2] } : search,
			);
		}
		expect(new Set(ids).size).toBe(9);
		for (const row of effects) expect(row).toMatchObject({ spent: 1, held: 0 });
	} finally {
		await fresh.close();
	}
}

for (const change of trials) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A37/A5 after adapter exposure: ${change}`,
		() =>
			withFixture((f) => exercise(f, change), {
				prepare: async () => ({
					outcome: "Check the preferred station",
					success: "Report search status",
					audience: "owner",
					stop: "One check",
					inputs: {},
					capabilities: ["compute", "memory.search"],
				}),
			}),
		20000,
	);
}
