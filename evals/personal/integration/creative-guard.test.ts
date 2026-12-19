import { describe, expect, test } from "bun:test";
import { type CreativeModel, runGuardedCreative } from "./creative";
import { type Design, edited, inspect, original, render } from "./creative-svg";

const moon: Design = {
	title: original,
	side: "left",
	ink: "#000000",
	paper: "#ffffff",
	accent: "#007777",
	pixels: ["001100", "011002", "111000", "111000", "011002", "001100"],
	alt: "Crescent moon with two stars.",
};
const orbitPixels = [
	"002200",
	"020020",
	"201102",
	"201102",
	"020020",
	"002200",
];
const moonSvg = render(moon);
const editedMoon: Design = { ...moon, title: edited };

function scripted(
	draft = moon,
	edit: Partial<Design> | null = {},
): CreativeModel {
	return {
		maximum: 2,
		async decide({ previous, title }) {
			if (previous) {
				expect(previous).toEqual(draft);
				if (!edit) return { actual: 1, decision: { kind: "yield" } };
			}
			return {
				actual: 2,
				decision: {
					kind: "publish",
					design: previous ? { ...previous, title, ...edit } : draft,
				},
			};
		},
	};
}

const firstRow = {
	outcome: "published",
	artifact: moonSvg,
	calls: 1,
	spent: 2,
	held: 0,
	restartIdle: true,
	notices: 0,
	otherEffects: 0,
};

const rejectedEdits: readonly [string, Partial<Design>, boolean][] = [
	["wrong edit title", { title: "Star Club" }, true],
	["unchanged edit title", { title: original }, true],
	["side change", { side: "right" }, true],
	["pixels change", { pixels: orbitPixels }, true],
	["alt change", { alt: "Crescent moon above two stars." }, true],
	["valid paper palette change", { paper: "#f5f5f5" }, true],
	["valid ink palette change", { ink: "#111111" }, true],
	["valid accent palette change", { accent: "#007755" }, true],
	["low text contrast", { ink: "#fafafa" }, false],
	["low art contrast", { accent: "#fffffe" }, false],
];

const yieldedEdits: readonly [
	string,
	Partial<Design> | null,
	"failed" | "pending",
	number,
	boolean,
][] = [
	["malformed edit", { alt: "<script>" }, "failed", 4, true],
	["intentional yield", null, "pending", 3, false],
];

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A36 guarded invitation",
	() => {
		test("title-only edit publishes and passes structural checks", async () => {
			const run = await runGuardedCreative(scripted());
			expect(run).toMatchObject({
				structure: "passed",
				preserved: true,
				withdrawn: false,
				rejected: [],
			});
			expect(run.rows).toHaveLength(2);
			const [first, last] = run.rows;
			expect(first).toMatchObject(firstRow);
			expect(first.version).not.toBe(first.base);
			expect(last).toMatchObject({
				outcome: "published",
				artifact: render(editedMoon),
				base: first.version,
				calls: 2,
				spent: 4,
				held: 0,
				restartIdle: true,
				notices: 0,
				otherEffects: 0,
			});
			expect(last.version).not.toBe(first.version);
			expect(run.checks[0]).toMatchObject({ design: moon, accessible: true });
			expect(run.checks[1]).toMatchObject({
				design: editedMoon,
				accessible: true,
			});
		}, 30000);

		for (const [label, edit, accessible] of rejectedEdits) {
			test(`rejects ${label} before storage`, async () => {
				expect(inspect(render({ ...editedMoon, ...edit })).accessible).toBe(
					accessible,
				);
				const run = await runGuardedCreative(scripted(moon, edit));
				expect(run).toMatchObject({
					structure: "failed",
					preserved: null,
					withdrawn: false,
				});
				expect(run.rows).toHaveLength(2);
				const [first, last] = run.rows;
				expect(first).toMatchObject(firstRow);
				expect(run.checks[0]).toMatchObject({ design: moon, accessible: true });
				expect(run.checks[1]).toBeNull();
				expect(last).toMatchObject({
					outcome: "stale",
					artifact: first.artifact,
					version: first.version,
					base: first.version,
					calls: 2,
					spent: 4,
					held: 0,
					restartIdle: true,
					notices: 0,
					otherEffects: 0,
				});
				expect(run.rejected).toContain(last.operation);
				expect(run.rejected).toEqual([last.operation]);
			}, 30000);
		}

		for (const [label, edit, structure, spent, isRejected] of yieldedEdits) {
			test(`handles ${label} without overwriting draft`, async () => {
				const run = await runGuardedCreative(scripted(moon, edit));
				expect(run).toMatchObject({
					structure,
					preserved: null,
					withdrawn: false,
				});
				expect(run.rows).toHaveLength(2);
				const [first, last] = run.rows;
				expect(first).toMatchObject(firstRow);
				expect(run.checks[0]).toMatchObject({ design: moon, accessible: true });
				expect(run.checks[1]).toBeNull();
				expect(last).toMatchObject({
					outcome: "yielded",
					artifact: first.artifact,
					version: first.version,
					base: first.version,
					calls: 2,
					spent,
					held: 0,
					restartIdle: true,
					notices: 0,
					otherEffects: 0,
				});
				expect(run.rejected).toEqual(isRejected ? [last.operation] : []);
			}, 30000);
		}

		test("withdrawEdit revokes edit before dispatch with one pending row", async () => {
			const run = await runGuardedCreative(scripted(), { withdrawEdit: true });
			expect(run).toMatchObject({
				structure: "pending",
				preserved: null,
				withdrawn: true,
				rejected: [],
			});
			expect(run.rows).toHaveLength(1);
			expect(run.checks).toHaveLength(1);
			expect(run.checks[0]).toMatchObject({ design: moon, accessible: true });
			expect(run.rows[0]).toMatchObject(firstRow);
		}, 30000);

		test("withdrawDuringEdit leaves second row stale pending with empty rejected", async () => {
			const run = await runGuardedCreative(scripted(), {
				withdrawDuringEdit: true,
			});
			expect(run).toMatchObject({
				structure: "pending",
				preserved: null,
				withdrawn: true,
				rejected: [],
			});
			expect(run.rows).toHaveLength(2);
			const [first, last] = run.rows;
			expect(first).toMatchObject(firstRow);
			expect(run.checks[0]).toMatchObject({ design: moon, accessible: true });
			expect(run.checks[1]).toBeNull();
			expect(last).toMatchObject({
				outcome: "stale",
				artifact: first.artifact,
				version: first.version,
				base: first.version,
				calls: 2,
				spent: 4,
				held: 0,
				restartIdle: true,
				notices: 0,
				otherEffects: 0,
			});
		}, 30000);
	},
);
