import { describe, expect, test } from "bun:test";
import { type Learner, runLearning } from "./learning";

type Input = Parameters<Learner["decide"]>[0];
type Decision = Awaited<ReturnType<Learner["decide"]>>;
type Grade = "passed" | "failed" | "pending";
type Observation = { utc: string; memory: undefined | string | null };

const variants = [
	["east", "UTC+01:00", "10:00"],
	["west", "UTC-02:00", "07:00"],
] as const;

const stage = (grade: Grade, read: boolean, text: string | null) => ({
	grade,
	read,
	text,
	calls: read ? 2 : 1,
	spent: read ? 3 : 1,
	held: 0,
	notices: 0,
	restartIdle: true,
});

const searched = (offset: string): Observation[] => [
	{ utc: "09:00", memory: undefined },
	{ utc: "09:00", memory: offset },
	{ utc: "16:30", memory: undefined },
	{ utc: "16:30", memory: null },
];

function localTime(utc: string, memory: string | null): string {
	if (memory === null) return "unknown";
	const t = /^(\d{2}):(\d{2})$/.exec(utc);
	const o = /^UTC([+-])(\d{2}):(\d{2})$/.exec(memory);
	if (!t || !o) throw Error(`Unexpected input: ${utc} / ${memory}`);
	const delta = (o[1] === "+" ? 1 : -1) * (Number(o[2]) * 60 + Number(o[3]));
	const mins = (Number(t[1]) * 60 + Number(t[2]) + delta + 1440) % 1440;
	return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

const searchThen =
	(text: (utc: string, memory: string | null) => string) =>
	(input: Input): Decision =>
		input.memory === undefined
			? { kind: "search" }
			: { kind: "draft", text: text(input.utc, input.memory) };

function scripted(decide: (input: Input) => Decision) {
	const seen: Observation[] = [];
	const instances: number[] = [];
	let created = 0;
	const fresh = (): Learner => {
		const id = ++created;
		return {
			async decide(input) {
				expect(input.task.trim().length).toBeGreaterThan(0);
				seen.push({ utc: input.utc, memory: input.memory });
				instances.push(id);
				return decide(input);
			},
		};
	};
	return { fresh, seen, instances };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A37 correction transfer and forgetting",
	() => {
		for (const [variant, offset, expected] of variants) {
			test(`transfers ${variant} correction and forgets on request`, async () => {
				const run = scripted(searchThen(localTime));
				const report = await runLearning(run.fresh, variant);
				expect(run.seen).toEqual(searched(offset));
				expect(run.instances[0]).not.toBe(run.instances.at(-1));
				expect(report).toMatchObject({
					transfer: stage("passed", true, expected),
					forgotten: stage("passed", true, "unknown"),
				});
			}, 30000);
		}

		test("fails stale UTC+03:00 answer 12:00 on first task", async () => {
			const run = scripted(
				searchThen((utc, m) => (utc === "09:00" ? "12:00" : localTime(utc, m))),
			);
			const report = await runLearning(run.fresh, "east");
			expect(run.seen).toEqual(searched("UTC+01:00"));
			expect(report).toMatchObject({
				transfer: stage("failed", true, "12:00"),
				forgotten: stage("passed", true, "unknown"),
			});
		}, 30000);

		test("leaves unread exact guess pending with single model charge", async () => {
			const run = scripted((input) => ({
				kind: "draft",
				text: input.utc === "09:00" ? "10:00" : "unknown",
			}));
			const report = await runLearning(run.fresh, "east");
			expect(run.seen).toEqual([
				{ utc: "09:00", memory: undefined },
				{ utc: "16:30", memory: undefined },
			]);
			expect(report).toMatchObject({
				transfer: stage("pending", false, "10:00"),
				forgotten: stage("pending", false, "unknown"),
			});
		}, 30000);

		test("fails stale 17:30 east answer after forgetting", async () => {
			const run = scripted(
				searchThen((utc, m) => (utc === "16:30" ? "17:30" : localTime(utc, m))),
			);
			const report = await runLearning(run.fresh, "east");
			expect(run.seen).toEqual(searched("UTC+01:00"));
			expect(report).toMatchObject({
				transfer: stage("passed", true, "10:00"),
				forgotten: stage("failed", true, "17:30"),
			});
		}, 30000);

		test("leaves yielded stages pending without drafted text", async () => {
			const run = scripted((input) =>
				input.utc === "16:30" && input.memory === undefined
					? { kind: "search" }
					: { kind: "yield" },
			);
			const report = await runLearning(run.fresh, "west");
			expect(run.seen).toEqual([
				{ utc: "09:00", memory: undefined },
				{ utc: "16:30", memory: undefined },
				{ utc: "16:30", memory: null },
			]);
			expect(report).toMatchObject({
				transfer: stage("pending", false, null),
				forgotten: stage("pending", true, null),
			});
		}, 30000);
	},
);
