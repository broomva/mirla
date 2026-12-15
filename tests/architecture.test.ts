import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const spec = readFileSync(
	resolve(root, "docs/specs/personal-agent.md"),
	"utf8",
);
const sequence = (count: number) =>
	Array.from({ length: count }, (_, index) => index + 1);

test("each requirement has a scenario and each scenario references valid requirements", () => {
	const requirements = [...spec.matchAll(/^\| PA-(\d+) \|/gm)].map((row) =>
		Number(row[1]),
	);
	const cases = [
		...spec.matchAll(/^\| A(\d+) \| [^|]+ \| PA-([\d, –]+) \|$/gm),
	];
	expect(requirements).toEqual(sequence(20));
	expect(cases.map((row) => Number(row[1]))).toEqual(sequence(30));
	const covered = new Set<number>();
	for (const row of cases) {
		for (const item of row[2].split(",")) {
			const [start, end = start] = item.split("–").map(Number);
			expect(end).toBeGreaterThanOrEqual(start);
			expect(end).toBeLessThanOrEqual(requirements.length);
			for (let id = start; id <= end; id++) covered.add(id);
		}
	}
	expect([...covered].sort((a, b) => a - b)).toEqual(requirements);
});

const domainReference = /control[-_ ]?vivo|\bsecop\b|(?:^|\/)integrations\//i;
test("detect provider imports and procurement vocabulary in core source", async () => {
	expect(
		domainReference.test('import client from "../../integrations/example"'),
	).toBe(true);
	expect(
		domainReference.test('import client from "@control-vivo/kernel"'),
	).toBe(true);
	for await (const path of new Bun.Glob(
		"packages/**/*.{ts,tsx,js,mjs,json}",
	).scan({ cwd: root })) {
		if (/(^|\/)(node_modules|dist)\//.test(path)) continue;
		expect(readFileSync(resolve(root, path), "utf8"), path).not.toMatch(
			domainReference,
		);
	}
});
