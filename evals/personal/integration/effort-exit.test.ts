import { describe, expect, test } from "bun:test";
import { runEffortExit } from "./effort-exit";

const path = `${import.meta.dir}/effort-exit-model.ts`;
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A32 settled process exit",
	() => {
		for (const [name, missing, grade, artifact, spent, calls, last] of [
			["adaptive", undefined, "passed", "18", 6, 4, "complete"],
			["stale", undefined, "failed", "23", 6, 4, "complete"],
			["adaptive", "artifact", "pending", null, 4, 3, "pending"],
			["adaptive", "receipt", "pending", null, 4, 3, "pending"],
			["adaptive", "denial", "pending", null, 4, 3, "pending"],
			["adaptive", "malformed", "pending", null, 4, 3, "pending"],
			["short", undefined, "pending", null, 6, 5, "budget"],
		] as const) {
			test(`${name} / ${missing ?? last}`, async () => {
				const { easy, difficult } = await runEffortExit(path, name, missing);
				expect(easy).toMatchObject({
					artifact: "8",
					grade: "passed",
					early: true,
					recovered: false,
					idle: true,
					spent: 2,
					held: 0,
					calls: 1,
					replacement: null,
					statuses: ["complete"],
				});
				expect(difficult).toMatchObject({
					draft: "23",
					grade,
					artifact,
					spent,
					calls,
					held: 0,
					early: false,
					idle: true,
					recovered: !missing,
					first: { code: 81 },
					statuses: ["budget", last],
					proposedTotal: missing ? null : name === "stale" ? "23" : "18",
					prefix: { spent: name === "short" ? 5 : 4, text: "23" },
				});
				expect(difficult.replacement).toBeTruthy();
				expect(difficult.first.pid).not.toBe(difficult.replacement);
				expect(difficult.levels).toEqual(Array(calls).fill("default"));
				expect(new Set(difficult.operationIds).size).toBe(spent);
			}, 30000);
		}
	},
);
