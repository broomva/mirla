import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Workbook } from "exceljs";
import { compute } from "../../../apps/agent/computer";
import { withFixture } from "../../../apps/agent/fixture";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { grade } from "../fixtures/grade";
import { meeting } from "../fixtures/meeting";
import { runMeeting } from "./meeting";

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

for (const scenario of ["initial", "changed"] as const) {
	local(
		`A2 portable computation, publication and restore (${scenario})`,
		async () => {
			const program = readFileSync(
				new URL("./meeting-candidate.py", import.meta.url),
				"utf8",
			);
			expect(program).not.toMatch(/^PY$/m);
			const model = scripted((ctx) => {
				if (ctx.evidence.length) return wait;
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
					inputs: JSON.parse(pins),
				});
			});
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
