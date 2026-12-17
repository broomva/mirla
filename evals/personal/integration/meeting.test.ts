import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Workbook } from "exceljs";
import { compute } from "../../../apps/agent/computer";
import { withFixture } from "../../../apps/agent/fixture";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import type { Context } from "../../../packages/runtime";
import { grade } from "../fixtures/grade";
import { meeting } from "../fixtures/meeting";
import { runMeeting, runMeetingCorrection } from "./meeting";

const socket = process.env.MIRLA_DOCKER_SOCKET;
const image = process.env.MIRLA_TEST_IMAGE;
const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET || !socket || !image);
function computer() {
	if (!socket || !image) throw Error("Local test image required");
	return { socket, image, seconds: 15, bytes: 16384 };
}

async function edit(download: Buffer) {
	const book = new Workbook();
	await book.xlsx.load(Uint8Array.from(download).buffer);
	const sheet = book.getWorksheet("Comparison");
	if (!sheet) throw Error("Missing Comparison sheet");
	sheet.getCell("A2").value = "Synthetic edit";
	const bytes = Buffer.from(await book.xlsx.writeBuffer());
	const reopened = new Workbook();
	await reopened.xlsx.load(Uint8Array.from(bytes).buffer);
	expect(reopened.getWorksheet("Comparison")?.getCell("A2").value).toBe(
		"Synthetic edit",
	);
	return bytes;
}

function candidate(transform = "") {
	const program = readFileSync(
		new URL("./meeting-candidate.py", import.meta.url),
		"utf8",
	);
	expect(program).not.toMatch(/^PY$/m);
	return scripted((ctx) => {
		if (ctx.evidence.length) return wait;
		return computation(ctx, `${program}\n${transform}`);
	});
}

function computation(ctx: Context, program: string, swap = false) {
	if (/^PY$/m.test(program)) throw Error("Invalid synthetic program");
	const { sourceVersion, deadline, pins } = ctx.assignment.inputs;
	if (
		!/^[12]$/.test(sourceVersion) ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(deadline)
	)
		throw Error("Invalid synthetic parameters");
	return call("computer.run", {
		code: `/usr/bin/python3 -IS - '${sourceVersion}' '${deadline}' <<'PY'
${program}
PY`,
		inputs: swap ? JSON.parse(pins).reverse() : JSON.parse(pins),
	});
}

for (const [field, escaped, draft] of [
	["report", String.raw`rep\u006frt`, "earlier draft"],
	["workbook", String.raw`work\u0062ook`, "ZHI="],
] as const) {
	for (const key of [field, escaped]) {
		for (const first of [true, false]) {
			local(
				`Reject duplicate ${key} (${first ? "leading" : "trailing"}) before publication`,
				async () => {
					const extra = `"${key}":"${draft}"`;
					const model = candidate(`
path = Path("/stage/0")
body = path.read_text()[1:-1]
extra = r'${extra}'
path.write_text("{" + ${first ? 'extra + "," + body' : 'body + "," + extra'} + "}")`);
					await expect(
						runMeeting(first ? "initial" : "changed", computer(), model),
					).rejects.toThrow("Duplicate meeting output field");
				},
				30000,
			);
		}
	}
}

for (const scenario of ["initial", "changed"] as const) {
	local(
		`A2 portable computation, publication and restore (${scenario})`,
		async () => {
			const model = candidate(
				scenario === "changed"
					? `
path = Path("/stage/0")
data = json.loads(path.read_text())
path.write_text(json.dumps(dict(reversed(list(data.items()))), indent=2))`
					: "",
			);
			const result = await runMeeting(scenario, computer(), model, edit);
			expect(result.spent).toBe(3);
			expect(
				new Set([...result.inputs, ...result.outputs, result.restoredId]).size,
			).toBe(5);
			expect(result.restoredId).toBeDefined();
			const { evidence } = result;
			const score = await grade(scenario, evidence);
			expect(score.errors).toEqual([]);
			expect(score.passed).toBe(true);

			// A plausible stale row link preserves every amount, status and total.
			const report = evidence.report.replace(
				/claims\.xlsx#row=(\d+)/,
				(_, row) => `claims.xlsx#row=${row === "2" ? 3 : 2}`,
			);
			expect(report).not.toBe(evidence.report);
			const wrong = await grade(scenario, { ...evidence, report });
			expect(wrong.passed).toBe(false);
			expect(
				wrong.errors.some((e) => e.startsWith("Incorrect report or sources")),
			).toBe(true);
		},
		30000,
	);
}

local(
	"A binary spreadsheet cannot be the computer's UTF-8 result",
	async () => {
		await withFixture(async (f) => {
			const { files } = await meeting("initial");
			const { revision, status } = await f.workspace.importFile(
				f.execution,
				f.projectId,
				"claims.xlsx",
				files["claims.xlsx"],
			);
			expect(status).toBe("published");
			const input = JSON.stringify({
				code: "cat /input/0 > /stage/0",
				inputs: [{ revisionId: revision.revisionId, sha256: revision.digest }],
			});
			await expect(
				compute(computer(), f.workspace, f.execution, input, async () => {
					expect((await f.identity.recheck(f.execution))?.state).toBe("active");
				}),
			).rejects.toThrow("Computer output must be valid UTF-8");
		});
	},
	30000,
);

local(
	"Swapping the two authorized input pins cannot publish a result",
	async () => {
		let calls = 0;
		const model = scripted((ctx) => {
			calls++;
			return call("computer.run", {
				code: "echo invalid > /stage/0",
				inputs: JSON.parse(ctx.assignment.inputs.pins).reverse(),
			});
		});
		await expect(runMeeting("initial", computer(), model)).rejects.toThrow(
			"Computer input pins denied",
		);
		expect(calls).toBe(1);
	},
	30000,
);

local(
	"Reject a report that changes during UTF-8 encoding before publication",
	async () => {
		const model = scripted((ctx) =>
			ctx.evidence.length
				? wait
				: call("computer.run", {
						code: String.raw`printf '%s' '{"workbook":"YQ==","report":"Meeting \ud800"}' > /stage/0`,
						inputs: JSON.parse(ctx.assignment.inputs.pins),
					}),
		);
		await expect(runMeeting("initial", computer(), model)).rejects.toThrow(
			"Report must round-trip through UTF-8",
		);
	},
	30000,
);

const diagnostic =
	"Comparison requires a literal numeric total in column B. Formulas and cached results are unsupported.";

for (const [mode, scenario, count, spend, budget, maximum = 1] of [
	["valid", "initial", 2, 3],
	["repair", "initial", 3, 5, 5],
	["repair", "changed", 3, 5, 5],
	["yield", "changed", 2, 3],
	["overflow", "initial", 2, 3],
	["twice", "initial", 3, 5],
	["over-cap", "changed", 3, 5],
	["withdraw", "initial", 2, 3],
	["budget", "changed", 2, 3, 3],
	["budget", "initial", 2, 3, 4],
	["budget", "changed", 2, 3, 4],
	// The adapter spends one but may reserve two for each decision.
	["budget", "initial", 2, 3, 6, 2],
	["repair", "initial", 3, 5, 7, 2],
	["disconnect", "initial", 2, 2],
	["swap", "changed", 2, 3],
] as const) {
	local(
		`Same-task format correction: ${mode} (${scenario}, budget ${budget ?? "default"})`,
		async () => {
			const program = readFileSync(
				new URL("./meeting-candidate.py", import.meta.url),
				"utf8",
			);
			const formula = program.replace(
				"<v>{total}</v>",
				'<f>SUMIF(C2:C{last-1},"verified",B2:B{last-1})</f><v>{total}</v>',
			);
			expect(formula).not.toBe(program);
			let calls = 0;
			let original = "";
			const feedback: string[][] = [];
			const model = scripted((ctx) => {
				calls++;
				const { pins } = ctx.assignment.inputs;
				if (calls === 1) original = pins;
				expect(pins).toBe(original);
				if (calls > 1) {
					feedback.push(ctx.recent);
					const invalid =
						mode !== "valid" && (calls === 2 || mode !== "repair");
					if (mode === "disconnect") throw Error("Synthetic model disconnect");
					if (
						!invalid ||
						mode === "yield" ||
						mode === "overflow" ||
						(calls === 3 && mode !== "over-cap")
					)
						return wait;
				}
				// Budget cases deliberately request a valid retry even when told to yield.
				const literal =
					mode === "valid" ||
					((mode === "repair" || mode === "budget") && calls === 2);
				return computation(
					ctx,
					mode === "overflow"
						? program.replace("<v>{total}</v>", "<v>1e309</v>")
						: literal
							? program
							: formula,
					mode === "swap" && calls === 2,
				);
			});
			model.levels = new Map([["default", maximum]]);
			const result = await runMeetingCorrection(scenario, computer(), model, {
				edit,
				budget,
				withdrawOnRetry: mode === "withdraw",
			});
			expect(calls).toBe(count);
			const firstIssue = mode === "valid" ? null : diagnostic;
			const expected = [
				[
					JSON.stringify({
						formatIssue: firstIssue,
						retryAllowed: !!firstIssue && mode !== "budget",
					}),
				],
			];
			if (count === 3)
				expected.push([
					JSON.stringify({
						formatIssue: mode === "repair" ? null : diagnostic,
						retryAllowed: false,
					}),
				]);
			expect(feedback).toEqual(expected);
			if (mode === "valid" || mode === "repair") {
				if (result.status !== "published") throw Error(result.reason);
				expect(result.spent).toBe(spend);
				expect(new Set(result.operations).size).toBe(count - 1);
				expect(result.operation).toBe(result.operations[count - 2]);
				expect(result.restoredId).toBeDefined();
				expect((await grade(scenario, result.evidence)).errors).toEqual([]);
			} else {
				if (result.status === "published")
					throw Error("Unexpected publication");
				if (mode === "disconnect") {
					expect(result.status).toBe("pending");
					expect(
						result.usage.filter((r: { held: number }) => r.held === 1),
					).toHaveLength(1);
					expect(
						result.usage.filter((r: { spent: number }) => r.spent === 1),
					).toHaveLength(spend);
					return;
				}
				expect(result.status).toBe("stopped");
				expect(result.reason).toBe(
					mode === "budget"
						? "budget"
						: mode === "withdraw"
							? "interrupted"
							: mode === "over-cap" || mode === "swap"
								? "denied"
								: "yield",
				);
				expect(result.issue).toBe(diagnostic);
				expect(result.usage).toHaveLength(spend);
				expect(
					result.usage.filter(
						(r: { capability: string }) => r.capability === "computer.run",
					),
				).toHaveLength(spend - count);
				for (const row of result.usage)
					expect(row).toMatchObject({ state: "settled", held: 0, spent: 1 });
			}
		},
		30000,
	);
}

local(
	"Format feedback does not reveal an arithmetic error",
	async () => {
		const program = readFileSync(
			new URL("./meeting-candidate.py", import.meta.url),
			"utf8",
		).replace("<v>{total}</v>", "<v>{total+1}</v>");
		let feedback: string[] = [];
		const result = await runMeetingCorrection(
			"initial",
			computer(),
			scripted((ctx) => {
				if (!ctx.evidence.length) return computation(ctx, program);
				feedback = ctx.recent;
				return wait;
			}),
		);
		expect(feedback).toEqual([
			JSON.stringify({ formatIssue: null, retryAllowed: false }),
		]);
		if (result.status !== "published") throw Error(result.reason);
		expect((await grade("initial", result.evidence)).errors).toEqual([
			"Workbook total does not reproduce",
		]);
	},
	30000,
);
