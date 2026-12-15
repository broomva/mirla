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

const requirementRange = /^\d{2}(?:–\d{2})?$/;

test("reject malformed requirement ranges", () => {
	for (const item of ["03–05–99", "03–", "", "03 04"]) {
		expect(requirementRange.test(item)).toBe(false);
	}
});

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
			expect(item.trim()).toMatch(requirementRange);
			const [start, end = start] = item.trim().split("–").map(Number);
			expect(end).toBeGreaterThanOrEqual(start);
			expect(end).toBeLessThanOrEqual(requirements.length);
			for (let id = start; id <= end; id++) covered.add(id);
		}
	}
	expect([...covered].sort((a, b) => a - b)).toEqual(requirements);
});

const domainReference =
	/control[-_ ]?vivo|\bsecop\b|(?:^|["'`/])integrations\//i;
const coreFiles = new Bun.Glob(
	"{apps,packages}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,json}",
);

test("detect provider imports and procurement vocabulary in core source", async () => {
	expect(
		domainReference.test('import client from "../../integrations/example"'),
	).toBe(true);
	expect(
		domainReference.test('import client from "@control-vivo/kernel"'),
	).toBe(true);
	expect(
		domainReference.test('import client from "integrations/example"'),
	).toBe(true);
	expect(coreFiles.match("apps/agent/index.ts")).toBe(true);
	expect(coreFiles.match("packages/runtime/src/index.ts")).toBe(true);
	expect(coreFiles.match("integrations/example/index.ts")).toBe(false);
	for await (const path of coreFiles.scan({ cwd: root })) {
		if (/(^|\/)(node_modules|dist)\//.test(path)) continue;
		expect(readFileSync(resolve(root, path), "utf8"), path).not.toMatch(
			domainReference,
		);
	}
});
