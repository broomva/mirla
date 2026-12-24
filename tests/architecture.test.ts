import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type Argument, parseSync, Visitor } from "oxc-parser";

import {
	checkCredentialExits,
	formatCredentialExitsReport,
} from "./credential-exits";

test("broker credential accesses match reviewed destinations", () => {
	const report = checkCredentialExits();
	expect(report.ok, formatCredentialExitsReport(report)).toBe(true);
});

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
		scenarioRows(`${spec}\n| A49 | A new scenario. | PA-03-05 |`),
	).toThrow("Malformed scenario");
});

function requirementIds(list: string) {
	const ids = new Set<number>();
	for (const item of list.split(",")) {
		expect(item.trim()).toMatch(requirementRange);
		const [start, end = start] = item.trim().split("–").map(Number);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThanOrEqual(start);
		expect(end).toBeLessThanOrEqual(28);
		for (let id = start; id <= end; id++) ids.add(id);
	}
	return ids;
}

test("each requirement has a scenario and each scenario references valid requirements", () => {
	const requirements = [...spec.matchAll(/^\| PA-(\d+) \|/gm)].map((row) =>
		Number(row[1]),
	);
	const cases = scenarioRows(spec);
	expect(requirements).toEqual(sequence(28));
	expect(cases.map((row) => Number(row[1]))).toEqual(sequence(48));
	const covered = new Set<number>();
	const teamCases = new Map<number, Set<number>>();

	for (const row of cases) {
		const ids = requirementIds(row[2]);
		if (Number(row[1]) >= 40) teamCases.set(Number(row[1]), ids);
		for (const id of ids) covered.add(id);
	}
	for (const [scenario, ids] of teamCases) {
		expect(
			[...ids].some((id) => id >= 24),
			`A${scenario} needs a team requirement`,
		).toBe(true);
	}
	for (const id of [24, 25, 26, 27, 28]) {
		expect(teamCases.get(48)?.has(id), `A48 must exercise PA-${id}`).toBe(true);
	}
	expect([...covered].sort((a, b) => a - b)).toEqual(requirements);
});

test("persistent behavior maps each verification row to its release criteria", () => {
	const guide = readFileSync(resolve(root, "evals/personal/AGENTS.md"), "utf8");
	const readme = readFileSync(resolve(root, "README.md"), "utf8");
	const section = (source: string, title: string) => {
		const parts = source.split(`\n## ${title}\n`);
		expect(parts).toHaveLength(2);
		return parts[1].split("\n## ")[0];
	};
	const behavior = section(spec, "Persistent agent behavior");
	const matrix = section(guide, "Persistent agent verification");
	expect(readme).toContain(
		"(docs/specs/personal-agent.md#persistent-agent-behavior)",
	);
	expect(readme).toContain(
		"(evals/personal/AGENTS.md#persistent-agent-verification)",
	);
	expect(behavior).toContain(
		"(../../evals/personal/AGENTS.md#persistent-agent-verification)",
	);
	expect(behavior).toContain("### Design decision");
	expect(matrix).toContain(
		"(../../docs/specs/personal-agent.md#persistent-agent-behavior)",
	);
	const scenarios = new Map(
		scenarioRows(spec).map((row) => [Number(row[1]), requirementIds(row[2])]),
	);
	const patterns = [
		["Watch", [6, 7, 38, 46], 10],
		["Durable goals", [3, 7, 31], 8],
		["Scheduled skills", [3, 4, 5], 7],
		["Shared due checks", [3, 10, 38], 17],
		["Consolidation", [5, 16, 37], 6],
		["Asynchronous team", [44, 45, 46, 47, 48], 16],
	] as const;
	const table = (text: string) => {
		const rows = text
			.split("\n")
			.filter((line) => line.startsWith("|"))
			.slice(2)
			.map((line) => line.split("|").map((cell) => cell.trim()));
		expect(rows.map((row) => row[1]).sort()).toEqual(
			patterns.map(([pattern]) => pattern).sort(),
		);
		return new Map(rows.map((row) => [row[1], row]));
	};
	const contracts = table(behavior);
	const checks = table(matrix);
	for (const [pattern, ids, anchor] of patterns) {
		const row = checks.get(pattern);
		const refs = contracts.get(pattern)?.[3] ?? "";
		expect(refs).toStartWith("PA-");
		const requirements = requirementIds(refs.slice(3));
		expect(requirements.has(anchor)).toBe(true);
		expect(row?.[2]).toBe(ids.map((id) => `A${id}`).join(", "));
		const links = [...(row?.[3] ?? "").matchAll(/\]\(([^)]+)\)/g)];
		expect(links.length).toBeGreaterThan(0);
		for (const [, path] of links) {
			expect(path).toEndWith(".test.ts");
			expect(statSync(resolve(root, "evals/personal", path)).isFile()).toBe(
				true,
			);
		}
		expect(row?.[4]).toBeTruthy();
		for (const id of ids)
			expect(
				scenarios.get(id)?.has(anchor),
				`A${id} must cover ${pattern}`,
			).toBe(true);
		for (const requirement of requirements)
			expect(
				ids.some((id) => scenarios.get(id)?.has(requirement)),
				`${pattern} needs a scenario for PA-${requirement}`,
			).toBe(true);
	}
});

const domainReference = /control[-_ ]?vivo|\bsecop\b|\bintegrations[/\\]/i;
const coreFiles = new Bun.Glob(
	"{apps,packages}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,json}",
);

function integrationReference(
	path: string,
	source: string,
	names: Set<string>,
) {
	const configFile = /(^|\/)tsconfig(?:\..+)?\.json$/.test(path);
	if (!names.size && !configFile) return;
	const references = new Set<string>();
	function addTypeReference(value: unknown) {
		if (typeof value !== "string") return;
		const path = value.replaceAll("\\", "/");
		references.add(path.replace(/^(?:.*\/)?node_modules\//, ""));
	}
	if (/(^|\/)package\.json$/.test(path)) {
		const manifest = JSON.parse(source);
		for (const field of [
			"dependencies",
			"devDependencies",
			"peerDependencies",
			"optionalDependencies",
			"overrides",
			"resolutions",
		]) {
			for (const [name, version] of Object.entries(manifest[field] ?? {})) {
				references.add(name);
				if (typeof version === "string")
					references.add(version.replace(/^(?:npm|workspace):/, ""));
			}
		}
		for (const command of Object.values<string>(manifest.scripts ?? {})) {
			for (const token of command.split(/[\s"'\x60=;&|()]+/))
				references.add(token);
		}
	} else if (configFile) {
		const config = Bun.JSONC.parse(source);
		const object = (v: unknown): v is Record<string, unknown> =>
			v !== null && typeof v === "object" && !Array.isArray(v);
		if (
			!object(config) ||
			(config.compilerOptions !== undefined && !object(config.compilerOptions))
		)
			throw Error(`Invalid configuration in ${path}`);
		const bases =
			typeof config.extends === "string" ? [config.extends] : config.extends;
		for (const list of [bases, config.compilerOptions?.types]) {
			if (list === undefined) continue;
			if (
				!Array.isArray(list) ||
				!list.every((v) => typeof v === "string" && v.trim())
			)
				throw Error(`Invalid type references in ${path}`);
			for (const ref of list) addTypeReference(ref);
		}
	} else if (!path.endsWith(".json")) {
		const parsed = parseSync(path, source);
		if (parsed.errors.length)
			throw new Error(`Cannot check provider imports in ${path}`);
		// Only leading line comments can be TypeScript reference directives.
		const firstStatement = parsed.program.body[0]?.start ?? source.length;
		for (const comment of parsed.comments) {
			if (comment.start >= firstStatement) break;
			if (comment.type !== "Line") continue;
			const directive = /^\/\s*<reference\s+([^>]*)\/>/i.exec(comment.value);
			if (directive)
				addTypeReference(
					/(?:^|\s)(?:types|path)\s*=\s*(["'])(.*?)\1/i.exec(directive[1])?.[2],
				);
		}
		function unwrap(node: Argument) {
			while (
				node.type === "TSAsExpression" ||
				node.type === "TSTypeAssertion" ||
				node.type === "TSSatisfiesExpression" ||
				node.type === "TSNonNullExpression" ||
				node.type === "TSInstantiationExpression" ||
				node.type === "ParenthesizedExpression" ||
				node.type === "ChainExpression"
			)
				node = node.expression;
			return node;
		}
		function staticString(argument: Argument | undefined) {
			const node = argument && unwrap(argument);
			if (node?.type === "Literal" && typeof node.value === "string")
				return node.value;
			if (node?.type === "TemplateLiteral" && !node.expressions.length)
				return node.quasis[0].value.cooked;
		}
		function collect(node: Argument | undefined) {
			const value = staticString(node);
			if (typeof value === "string") references.add(value);
		}
		new Visitor({
			ImportDeclaration(node) {
				references.add(node.source.value);
			},
			ExportAllDeclaration(node) {
				references.add(node.source.value);
			},
			ExportNamedDeclaration(node) {
				if (node.source) references.add(node.source.value);
			},
			TSExternalModuleReference(node) {
				references.add(node.expression.value);
			},
			TSImportType(node) {
				references.add(node.source.value);
			},
			ImportExpression(node) {
				collect(node.source);
			},
			CallExpression({ callee: target, arguments: args }) {
				const callee = unwrap(target);
				if (
					(callee.type === "Identifier" && callee.name === "require") ||
					(callee.type === "MemberExpression" &&
						(callee.computed
							? staticString(callee.property) === "require"
							: callee.property.type === "Identifier" &&
								callee.property.name === "require"))
				)
					collect(args[0]);
			},
		}).visit(parsed.program);
	}
	for (const name of names) {
		for (const reference of references) {
			if (
				reference === name ||
				reference.startsWith(`${name}/`) ||
				reference.startsWith(`${name}@`)
			)
				return name;
		}
	}
}

test("recognize package references without treating ordinary source strings as dependencies", () => {
	const names = new Set(["@mirla/records", "archive"]);
	for (const text of [
		'import "@mirla/records"',
		'import("archive/subpath")',
		'require("archive")',
		'require("archive" as const)',
		'import("archive" as const)',
		'require(<string>"archive")',
		'require(("archive" satisfies string)!)',
		'(require as any)("archive")',
		'module[("require" as const)]("archive")',
		'module.require!("archive")',
		'module.require("archive")',
		'module["require"]("archive")',
		'module[`require`]("archive")',
		"module[`require`](`archive/subpath`)",
		"require(`archive`)",
		"import(`archive`)",
		'export * from "archive"',
		'import type { X } from "archive"',
		'export { X } from "archive"',
		'type X = import("archive").X',
		'import X = require("archive")',
	]) {
		expect(integrationReference("index.ts", text, names)).toBeDefined();
	}
	for (const text of [
		'import "@mirla/records-extra"',
		'const action = "archive"',
		'module[`other`]("archive")',
		`module[\`require\${suffix}\`]("archive")`,
	]) {
		expect(integrationReference("index.ts", text, names)).toBeUndefined();
	}
	for (const manifest of [
		{ dependencies: { "@mirla/records": "workspace:*" } },
		{ dependencies: { alias: "npm:@mirla/records@1" } },
		{ scripts: { start: "bun run --filter @mirla/records start" } },
		{ scripts: { start: 'bun --filter="@mirla/records" start' } },
	]) {
		expect(
			integrationReference("package.json", JSON.stringify(manifest), names),
		).toBe("@mirla/records");
	}
});

test("reject provider type dependencies in TypeScript configs and directives", () => {
	const names = new Set(["@mirla/records", "archive"]);
	for (const config of [
		{ extends: "@mirla/records" },
		{ extends: ["./base.json", "@mirla/records/config.json"] },
		{ compilerOptions: { types: ["bun", "@mirla/records/globals"] } },
	]) {
		expect(
			integrationReference("tsconfig.json", JSON.stringify(config), names),
		).toBe("@mirla/records");
	}
	expect(
		integrationReference(
			"packages/runtime/tsconfig.build.json",
			'{ /* build */ "compilerOptions": { "types": ["archive"], }, }',
			names,
		),
	).toBe("archive");
	for (const directive of [
		'/// <reference types="@mirla/records" />',
		"/// <reference types='@mirla/records/globals' />",
		'/// <reference path="@mirla/records/index.d.ts" />',
		'/// <reference path="../../node_modules/@mirla/records/index.d.ts" />',
	]) {
		expect(
			integrationReference(
				"index.d.ts",
				`/* header */\n${directive}\nexport {};`,
				names,
			),
		).toBe("@mirla/records");
	}
});

test("require root TypeScript config and reject malformed type references without adapters", () => {
	expect([...corePaths()]).toContain("tsconfig.json");
	for (const config of [
		null,
		[],
		{ extends: 123 },
		{ extends: ["base", null] },
		{ compilerOptions: [] },
		{ compilerOptions: { types: "archive" } },
		{ compilerOptions: { types: [""] } },
	]) {
		expect(() =>
			integrationReference("tsconfig.json", JSON.stringify(config), new Set()),
		).toThrow("Invalid");
	}
});
test("allow unrelated types, local declarations and directive examples", () => {
	const names = new Set(["archive"]);
	const config = {
		extends: "./archive/base.json",
		compilerOptions: { types: ["bun", "archive-extra"] },
	};
	expect(
		integrationReference("tsconfig.json", JSON.stringify(config), names),
	).toBeUndefined();
	for (const source of [
		'/// <reference types="archive-extra" />',
		'/// <reference path="./archive/local.d.ts" />',
		'const example = `/// <reference types="archive" />`',
		'export {};\n/// <reference types="archive" />',
	]) {
		expect(integrationReference("index.ts", source, names)).toBeUndefined();
	}
});

function* corePaths() {
	yield "package.json";
	yield "tsconfig.json";
	yield* new Bun.Glob("tsconfig.*.json").scanSync({ cwd: root });
	yield* coreFiles.scanSync({ cwd: root });
}

function scanSource(path: string, text: string) {
	if (!/(^|\/)package\.json$/.test(path)) return text;
	const manifest = JSON.parse(text);
	// Workspace discovery alone grants no access to the registered adapters.
	if (path === "package.json" && Array.isArray(manifest.workspaces)) {
		manifest.workspaces = manifest.workspaces.filter(
			(entry: unknown) => entry !== "integrations/*",
		);
	}
	return JSON.stringify(manifest);
}

test("workspace discovery is allowed but aliased provider paths are dependencies", () => {
	const discovery = { workspaces: ["integrations/*"] };
	expect(scanSource("package.json", JSON.stringify(discovery))).not.toMatch(
		domainReference,
	);
	for (const entry of ["../control-vivo", "integrations/records"]) {
		const text = JSON.stringify({
			workspaces: [...discovery.workspaces, entry],
		});
		expect(scanSource("package.json", text)).toMatch(domainReference);
	}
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
		expect(integrationReference(path, source, names), path).toBeUndefined();
		expect(source, path).not.toMatch(domainReference);
	}
});

test("integrated autonomy links every evidence area to a runnable baseline", () => {
	const guide = readFileSync(resolve(root, "evals/personal/AGENTS.md"), "utf8");
	const execution = readFileSync(
		resolve(root, "docs/specs/execution-frameworks.md"),
		"utf8",
	);
	const readme = readFileSync(resolve(root, "README.md"), "utf8");
	for (const [path, doc, heading] of [
		["docs/specs/personal-agent.md", spec, "Integrated autonomy"],
		[
			"docs/specs/execution-frameworks.md",
			execution,
			"Replaying a changing day",
		],
		["evals/personal/AGENTS.md", guide, "Integrated autonomy checks"],
	]) {
		const anchor = heading.toLowerCase().replaceAll(" ", "-");
		expect(doc.split(`\n## ${heading}\n`)).toHaveLength(2);
		expect(readme).toContain(`(${path}#${anchor})`);
		for (const other of [spec, execution, guide])
			if (other !== doc) expect(other).toContain(`#${anchor})`);
	}
	const section = guide
		.split("\n## Integrated autonomy checks\n")[1]
		.split("\n## ")[0];
	const rows = section
		.split("\n")
		.filter((line) => line.startsWith("|"))
		.slice(2)
		.map((line) => line.split("|").map((cell) => cell.trim()));
	expect(rows.map((row) => row[1])).toEqual([
		"Observation",
		"Supervision",
		"Environment",
		"Opportunity",
		"Memory",
		"Economics",
		"Regression",
	]);
	for (const [, area, control, gap] of rows) {
		const link = control.match(/\]\(([^)]+\.test\.ts)\)/);
		if (!link) throw Error(`Missing test link for ${area}`);
		expect(statSync(resolve(root, "evals/personal", link[1])).isFile()).toBe(
			true,
		);
		expect(gap, area).toBeTruthy();
	}
});
