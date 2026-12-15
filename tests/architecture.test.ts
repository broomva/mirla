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

function scenarioRows(markdown: string) {
	return markdown
		.split("\n")
		.filter((line) => /^\s*\|\s*A\d/.test(line))
		.map((line) => {
			const row = /^\| A(\d+) \| [^|]+ \| PA-([\d, –]+) \|$/.exec(line);
			if (!row) throw new Error(`Malformed scenario: ${line}`);
			return row;
		});
}

test("reject an additional malformed scenario instead of skipping it", () => {
	expect(() =>
		scenarioRows(`${spec}\n| A31 | A new scenario. | PA-03-05 |`),
	).toThrow("Malformed scenario");
});

test("each requirement has a scenario and each scenario references valid requirements", () => {
	const requirements = [...spec.matchAll(/^\| PA-(\d+) \|/gm)].map((row) =>
		Number(row[1]),
	);
	const cases = scenarioRows(spec);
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

const domainReference = /control[-_ ]?vivo|\bsecop\b|\bintegrations[/\\]/i;
const coreFiles = new Bun.Glob(
	"{apps,packages}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,json}",
);

function integrationReference(source: string, names: Set<string>) {
	for (const match of source.matchAll(
		/["'`](?:npm:|workspace:)?((?:@[^/"'`\s]+\/)?[^/@\s"'`]+)(?=["'`/@])/g,
	)) {
		if (names.has(match[1])) return match[1];
	}
}

test("catch adapters by workspace name, including subpaths and manifest entries", () => {
	const names = new Set(["@mirla/records", "archive"]);
	for (const text of [
		'import "@mirla/records"',
		'import("archive/subpath")',
		'"@mirla/records": "workspace:*"',
		'"alias": "npm:@mirla/records@1"',
	]) {
		expect(integrationReference(text, names)).toBeDefined();
	}
	expect(
		integrationReference('import "@mirla/records-extra"', names),
	).toBeUndefined();
});

function* corePaths() {
	yield "package.json";
	yield "tsconfig.json";
	yield* coreFiles.scanSync({ cwd: root });
}

function scanSource(path: string, text: string) {
	if (!/(^|\/)package\.json$/.test(path)) return text;
	const manifest = JSON.parse(text);
	// Workspace discovery alone grants no access to the registered adapters.
	if (path === "package.json") delete manifest.workspaces;
	return JSON.stringify(manifest);
}

test("workspace discovery is allowed but aliased provider paths are dependencies", () => {
	const discovery = { workspaces: ["integrations/*"] };
	expect(scanSource("package.json", JSON.stringify(discovery))).not.toMatch(
		domainReference,
	);
	for (const alias of [
		"file:integrations/records",
		"link:integrations/records",
		"file:../../integrations/records",
		"integrations\\records",
	]) {
		const text = JSON.stringify({ ...discovery, dependencies: { alias } });
		expect(scanSource("package.json", text)).toMatch(domainReference);
		expect(
			scanSource(
				"packages/runtime/package.json",
				JSON.stringify({ dependencies: { alias } }),
			),
		).toMatch(domainReference);
	}
});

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
	expect([...corePaths()]).toContain("package.json");
	expect(coreFiles.match("apps/agent/index.ts")).toBe(true);
	expect(coreFiles.match("packages/runtime/src/index.ts")).toBe(true);
	expect(coreFiles.match("integrations/example/index.ts")).toBe(false);
	const names = new Set<string>();
	for await (const manifest of new Bun.Glob("integrations/*/package.json").scan(
		{ cwd: root },
	)) {
		const { name } = JSON.parse(readFileSync(resolve(root, manifest), "utf8"));
		if (typeof name !== "string" || !name.trim())
			throw new Error(`Missing integration name in ${manifest}`);
		names.add(name);
	}
	for (const path of corePaths()) {
		if (/(^|\/)(node_modules|dist)\//.test(path)) continue;
		const source = scanSource(path, readFileSync(resolve(root, path), "utf8"));
		expect(integrationReference(source, names), path).toBeUndefined();
		expect(source, path).not.toMatch(domainReference);
	}
});
