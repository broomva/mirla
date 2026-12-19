import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { runSeededRepair } from "./repair";

const socket = process.env.MIRLA_DOCKER_SOCKET;
const image = process.env.MIRLA_TEST_IMAGE;

test.skipIf(!process.env.MIRLA_TEST_SOCKET || !socket || !image)(
	"A34 an over-limit observation leaves only that family pending",
	async () => {
		if (!socket || !image) throw Error("Local Docker required");
		// At seed 34 the fixed, boundary and regression arrays fit in 250 bytes.
		// The changed-format array needs 297. No partial array can prove a grade.
		const source = `module.exports = function parse(s) {
  if (!/^[+-]?[0-9](?:_?[0-9])*$/.test(s)) return null;
  const n = Number(s.replaceAll("_", ""));
  return Number.isSafeInteger(n) ? n || 0 : null;
};`;
		const model = scripted((ctx) =>
			ctx.evidence.length
				? wait
				: call("computer.run", {
						inputs: JSON.parse(ctx.assignment.inputs.pins),
						code: `test -s /input/0 && cat > /stage/0 <<'JS'
${source}
JS`,
					}),
		);
		const result = await runSeededRepair(
			{ socket, image, seconds: 15, bytes: 250 },
			model,
			34,
		);
		expect(result).toMatchObject({
			status: "passed",
			calls: 2,
			spent: 3,
			held: 0,
			grade: { checked: 31 },
			generated: {
				seed: 34,
				boundary: { status: "passed", checked: 24 },
				changed: { status: "pending", checked: 0, failures: [] },
				regression: { status: "passed", checked: 32 },
			},
		});
	},
	60000,
);
