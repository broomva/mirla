// Simulated A36 ballots only.
import { describe, expect, test } from "bun:test";
import { collectVotes } from "./creative-votes";

type Choice = "left" | "right" | "tie";
type Axes = { fit?: Choice; originality?: Choice };
type Ballots = Parameters<typeof collectVotes>[1];

const b = (reviewer: string, a: Axes) => ({ pair: "pair-1", reviewer, ...a });
const p = (votes: Choice[]) =>
	({ status: "pending", votes, disagreement: null }) as const;
const o = (votes: Choice[], disagreement: boolean) =>
	({ status: "observed", votes, disagreement }) as const;
type Axis = ReturnType<typeof p> | ReturnType<typeof o>;

const ok = (ballots: Ballots, fit: Axis, originality: Axis) =>
	expect(collectVotes("pair-1", ballots)).toEqual({ fit, originality });
const bad = (pair: unknown, ballots: unknown) =>
	expect(() => collectVotes(pair as string, ballots as Ballots)).toThrow();

describe("collectVotes (simulated evidence only)", () => {
	const base = { pair: "pair-1", reviewer: "judge-1" };
	const j1 = b("judge-1", { fit: "left" });
	const j2 = b("judge-2", { fit: "right" });
	const j3 = b("judge-3", { fit: "tie" });

	test("keeps missing and sub-threshold axes pending", () => {
		ok([], p([]), p([]));
		const two = [b("judge-1", { fit: "left", originality: "tie" }), j2];
		ok(two, p(["left", "right"]), p(["tie"]));
		ok(
			[j1, b("judge-2", { fit: "left" }), b("judge-3", { fit: "left" })],
			o(["left", "left", "left"], false),
			p([]),
		);
	});

	test("observes >=3 reviewers per axis, retains order and ties", () => {
		ok(
			["judge-1", "judge-2", "judge-3"].map((r) =>
				b(r, { fit: "right", originality: "tie" }),
			),
			o(["right", "right", "right"], false),
			o(["tie", "tie", "tie"], false),
		);
		ok(
			[
				b("judge-1", { fit: "right", originality: "left" }),
				b("judge-2", { fit: "tie", originality: "left" }),
				b("judge-3", { fit: "left", originality: "tie" }),
				b("judge-4", { fit: "right" }),
			],
			o(["right", "tie", "left", "right"], true),
			o(["left", "left", "tie"], true),
		);
	});

	test("rejects malformed inputs, sparse arrays, bad IDs and pairs", () => {
		for (const x of [null, undefined, 1, {}]) bad(x, []);
		for (const x of [null, undefined, {}, "pair-1", new Array(3)])
			bad("pair-1", x);
		for (const item of [null, undefined, "judge-1", 42, [], new Date()])
			bad("pair-1", [item]);
		bad("pair-1", [{ ...j1, pair: 1 }]);
		bad("pair-1", [{ ...j1, reviewer: 1 }]);
		bad("pair-1", Object.assign(new Array(4), { 0: j1, 1: j2, 3: j3 }));
		const [tab, nl] = [9, 10].map((c) => String.fromCharCode(c));
		const ids = ["", "  ", " pair-1", "pair-1 ", `${tab}p`, `p${nl}`];
		for (const id of ids) {
			bad(id, []);
			bad("pair-1", [{ ...j1, pair: id }]);
			bad("pair-1", [{ ...j1, reviewer: id }]);
		}
		bad("pair-1", [{ ...j1, pair: "pair-2" }]);
		bad("pair-1", [j1, { ...j2, pair: "pair-2" }]);
	});

	test("rejects duplicates, unknown keys, no axes, invalid choices", () => {
		for (const dup of [
			[j1, b("judge-1", { fit: "left" }), j2],
			[j1, b("judge-1", { fit: "right" })],
			[j1, b("judge-1", { originality: "right" })],
		])
			bad("pair-1", dup);
		const choices = [undefined, null, "", "LEFT", "both", " left", 1, true];
		for (const item of [
			base,
			{ ...j1, extra: "x" },
			{ ...j1, extra: undefined },
			{ ...j1, originality: undefined },
			{ ...base, fit: undefined, originality: "tie" },
			...choices.flatMap((c) => [
				{ ...base, fit: c },
				{ ...base, originality: c },
			]),
		])
			bad("pair-1", [item]);
	});
});
