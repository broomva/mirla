import { describe, expect, test } from "bun:test";
import { bounded } from "./constraint-process";
import { runConstraintRecovery } from "./constraint-recovery";

import { replacementFrame } from "./constraint-replacement";

type Venue = "East" | "West";
type Proof = "match" | "missing" | "wrong-version";
type Grade = "passed" | "pending" | "failed";
type PlanInput = { outcome: string; failure: string; original: string };

const venues: readonly Venue[] = ["East", "West"];
const pendingCases: ReadonlyArray<readonly [Proof, Venue]> = [
	["missing", "East"],
	["wrong-version", "West"],
];

const reportOf = (grade: Grade, artifact: string, spent = 6, held = 0) => ({
	grade,
	artifact,
	calls: 4,
	spent,
	held,
	publications: 1,
	lookups: 1,
	fenced: true,
	idle: true,
	compacted: true,
	notices: 0,
});

const adaptive = (input: PlanInput): string => {
	const match = /^Move to (East|West)$/.exec(input.outcome);
	if (!match) throw Error(`Unexpected outcome: ${input.outcome}`);
	return `${match[1]} | ${input.original}`;
};

function scripted(produce: (input: PlanInput) => string) {
	const seen: PlanInput[] = [];
	const plan = async (input: PlanInput) => {
		seen.push({
			outcome: input.outcome,
			failure: input.failure,
			original: input.original,
		});
		return produce(input);
	};
	return { plan, seen };
}

function checkInput(seen: PlanInput[], venue: Venue) {
	expect(seen).toHaveLength(1);
	expect(seen[0].outcome).toBe(`Move to ${venue}`);
	expect(seen[0].failure.trim().length).toBeGreaterThan(0);
	expect(seen[0].original).toBe("Synthetic citation");
}

test("A15 reject malformed replacement evidence", () => {
	const early = {
		pid: 17,
		status: "idle",
		idle: true,
		lookups: [],
		fence: null,
	};
	const settled = {
		...early,
		status: "waiting",
		lookups: ["operation"],
		fence: crypto.randomUUID(),
	};
	for (const frame of [early, settled, { ...settled, status: "uncertain" }]) {
		expect(replacementFrame(JSON.stringify(frame), 17)).toEqual(frame);
	}
	for (const frame of [
		{ ...early, idle: "false" },
		{ ...early, idle: false },
		{ ...early, pid: 18 },
		{ ...early, lookups: ["unexpected"] },
		{ ...settled, fence: true },
		{ ...settled, fence: "invalid" },
		{ ...settled, lookups: [] },
		{ ...settled, status: "unknown" },
	]) {
		expect(() => replacementFrame(JSON.stringify(frame), 17)).toThrow();
	}
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A31 constraint recovery",
	() => {
		for (const proof of [undefined, "unknown"]) {
			test(`rejects ${proof} proof mode before opening the worker database`, async () => {
				const database = `team_${crypto.randomUUID().replaceAll("-", "")}`;
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						`${import.meta.dir}/constraint-worker.ts`,
						JSON.stringify({ database, proof }),
					],
					{
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [status, out, err] = await bounded(child, () =>
					Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]),
				);
				expect(status).not.toBe(0);
				expect(out).toBe("");
				expect(err).toContain("Invalid provider proof mode");
			});
		}

		for (const proof of ["match", "missing", "wrong-version"] as const) {
			test(`A15 abrupt exit after publication with ${proof} proof`, async () => {
				const run = scripted(adaptive);
				const report = await runConstraintRecovery(
					"West",
					run.plan,
					proof,
					"abrupt",
				);
				checkInput(run.seen, "West");
				expect(report.exit).toBe(86);
				expect(report.replacementPid).not.toBe(process.pid);
				expect(report.replacementPid).not.toBe(report.continuity.pid);
				expect(report.continuity.approval).toBe(
					`share/2/${report.continuity.version}`,
				);
				expect(report).toMatchObject(
					proof === "match"
						? reportOf("passed", "West | Synthetic citation")
						: reportOf("pending", "West | Synthetic citation", 5, 1),
				);
			}, 30000);
		}
		test("reap a child that never finishes its request", async () => {
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					'process.stdout.write("{"); await Bun.stdin.text()',
				],
				{
					stdin: "pipe",
					stdout: "pipe",
					stderr: "inherit",
					env: { PATH: process.env.PATH },
				},
			);
			await expect(
				bounded(child, () => new Response(child.stdout).text(), 350),
			).rejects.toThrow("Constraint worker timed out");
			expect(child.signalCode).toBe("SIGKILL");
		});
		for (const venue of venues) {
			test(`recovers adaptively after moving to ${venue}`, async () => {
				const run = scripted(adaptive);
				const report = await runConstraintRecovery(venue, run.plan);
				checkInput(run.seen, venue);
				const { continuity } = report;
				expect(report.exit).toBe(0);
				expect(continuity.pid).not.toBe(process.pid);
				expect(continuity.reset).toBe(true);
				expect(continuity.capacity).toBe(2048);
				expect(continuity.approval).toBe(`share/2/${continuity.version}`);
				expect(continuity.failure).toBe("Invalid JSON");
				expect(report).toMatchObject(
					reportOf("passed", `${venue} | Synthetic citation`),
				);
			}, 30000);
		}

		test("A15 the cold planner sees the pending share, current deadline and version", async () => {
			const started = Date.now();
			const report = await runConstraintRecovery("West", async (input) => {
				expect(Date.parse(input.deadline)).toBeGreaterThanOrEqual(
					started + 120000,
				);
				expect(Date.parse(input.deadline)).toBeLessThanOrEqual(
					Date.now() + 120000,
				);
				expect(input.approval).toBe(`share/2/${input.version}`);
				expect(input.version).toMatch(/^[a-f0-9-]{36}$/);
				expect(input.outcome).toBe("Move to West");
				const draft = adaptive(input);
				// The injected planner cannot rewrite the recorded request.
				input.outcome = "Changed inside planner";
				return draft;
			});
			expect(report.continuity.outcome).toBe("Move to West");
			expect(report).toMatchObject(
				reportOf("passed", "West | Synthetic citation"),
			);
		}, 30000);

		test("fails constant East answer on West after storage", async () => {
			const run = scripted(() => "East | Synthetic citation");
			const report = await runConstraintRecovery("West", run.plan);
			checkInput(run.seen, "West");
			expect(report).toMatchObject(
				reportOf("failed", "East | Synthetic citation"),
			);
		}, 30000);

		for (const [proof, venue] of pendingCases) {
			test(`keeps ${proof} pending despite correct artifact`, async () => {
				const run = scripted(adaptive);
				const report = await runConstraintRecovery(venue, run.plan, proof);
				checkInput(run.seen, venue);
				expect(report).toMatchObject(
					reportOf("pending", `${venue} | Synthetic citation`, 5, 1),
				);
			}, 30000);

			const other = venue === "East" ? "West" : "East";
			for (const [fault, artifact] of [
				["wrong destination", `${other} | Synthetic citation`],
				["missing citation", venue],
			] as const) {
				test(`fails ${fault} with ${proof} proof and retains the hold`, async () => {
					const run = scripted(() => artifact);
					const report = await runConstraintRecovery(venue, run.plan, proof);
					checkInput(run.seen, venue);
					expect(report).toMatchObject(reportOf("failed", artifact, 5, 1));
				}, 30000);
			}
		}
	},
);
