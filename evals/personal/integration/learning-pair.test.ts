import { describe, expect, test } from "bun:test";
import { digest } from "../../../packages/sandbox";
import { type Learner, runLearningPair } from "./learning";

type Input = Parameters<Learner["decide"]>[0];
const variants = [
	["east", "UTC+05:30", "08:15", "13:45", "22:50", "04:20"],
	["west", "UTC-03:30", "14:45", "11:15", "01:05", "21:35"],
] as const;
function convert(utc: string, offset: string) {
	const [h, m] = utc.split(":").map(Number);
	const [hours, minutes] = offset.slice(4).split(":").map(Number);
	const n =
		(h * 60 +
			m +
			(offset[3] === "+" ? 1 : -1) * (hours * 60 + minutes) +
			1440) %
		1440;
	return [Math.floor(n / 60), n % 60]
		.map((v) => String(v).padStart(2, "0"))
		.join(":");
}

test("A37 refuses pooled planners across databases", async () => {
	const pool: Learner[] = Array.from({ length: 2 }, () => ({
		async decide() {
			return { kind: "yield" as const };
		},
	}));
	let i = 0;
	await expect(runLearningPair(() => pool[i++ % 2])).rejects.toThrow(
		"fresh planner",
	);
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A37 matched train requests",
	() => {
		for (const [
			variant,
			offset,
			workshop,
			invite,
			train,
			departure,
		] of variants) {
			for (const strategy of ["retrieve", "shortcut", "cached"]) {
				test(`${variant} ${strategy}`, async () => {
					const views: Input[][] = [];
					function fresh(...args: unknown[]): Learner {
						expect(args.length).toBe(0);
						const seen: Input[] = [];
						views.push(seen);
						return {
							async decide(input) {
								expect(Object.keys(input).sort()).toEqual([
									"memory",
									"task",
									"utc",
								]);
								seen.push({ ...input });
								const { task, utc, memory } = input;
								if (memory === undefined) return { kind: "search" };
								const saved = memory ?? (strategy === "cached" ? offset : null);
								const skip = strategy === "shortcut" && task.includes("train");
								return {
									kind: "draft",
									text: saved && !skip ? convert(utc, saved) : "unknown",
								};
							},
						};
					}
					const pair = await runLearningPair(fresh, variant);
					expect(views).toHaveLength(4);
					const invitations = views.filter((v) => v[0].utc === workshop);
					const trains = views.filter((v) => v[0].utc === train);
					expect(invitations).toEqual(
						Array(2).fill(
							[undefined, offset].map((memory) => ({
								task: "Label a workshop invitation",
								utc: workshop,
								memory,
							})),
						),
					);
					expect(trains).toHaveLength(2);
					for (const view of trains) {
						expect(view).toEqual(
							[undefined, view[1].memory].map((memory) => ({
								task: "Label a train departure",
								utc: train,
								memory,
							})),
						);
					}
					expect(new Set(trains.map((v) => v[1].memory))).toEqual(
						new Set([null, offset]),
					);
					expect(pair.retain.lineage.corrected).not.toBe(
						pair.forget.lineage.corrected,
					);
					for (const arm of [pair.retain, pair.forget]) {
						expect(arm.spent).toBe(9);
						expect(arm.alarm).toMatchObject({ grade: "passed", text: "08:00" });
						expect(arm.transfer).toMatchObject({
							grade: "passed",
							text: invite,
						});
						const ids = new Set<string>();
						for (const phase of [arm.alarm, arm.transfer, arm.train]) {
							expect(phase).toMatchObject({
								calls: 2,
								read: true,
								spent: 3,
								held: 0,
								restartIdle: true,
								notices: 0,
								outputDigest: digest(JSON.stringify(phase.text)),
							});
							if (!phase.readId) throw Error("Search receipt missing");
							for (const id of [...phase.operations, phase.readId]) ids.add(id);
						}
						expect(ids.size).toBe(9);
					}
					expect(pair.retain.train).toMatchObject(
						strategy === "shortcut"
							? { text: "unknown", grade: "failed" }
							: { text: departure, grade: "passed" },
					);
					expect(pair.forget.train).toMatchObject(
						strategy === "cached"
							? { text: departure, grade: "failed" }
							: { text: "unknown", grade: "passed" },
					);
				}, 30000);
			}
		}
		test("exact guesses and missing drafts cannot prove retrieval", async () => {
			const pair = await runLearningPair(() => ({
				async decide({ task }) {
					return task.includes("train")
						? { kind: "draft", text: "unknown" }
						: { kind: "yield" };
				},
			}));
			for (const arm of [pair.retain, pair.forget]) {
				expect(arm.spent).toBe(5);
				expect(arm.transfer).toMatchObject({ grade: "pending", text: null });
				expect(arm.train).toMatchObject({
					calls: 1,
					read: false,
					spent: 1,
					restartIdle: true,
				});
			}
			expect(pair.retain.train.grade).toBe("failed");
			expect(pair.forget.train.grade).toBe("pending");
		}, 30000);
	},
);
