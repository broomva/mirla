import { describe, expect, test } from "bun:test";
import type { Execution } from "../../packages/identity";
import { digest } from "../../packages/sandbox";
import { WorkspaceAccessDenied } from "../../packages/workspace/access";
import {
	MAX_RESULT_BYTES,
	type ReadServices,
	readers,
	serializeFeedback,
} from "./reads";

const OP = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const FILE = "33333333-3333-4333-8333-333333333333";
const REVISION = "44444444-4444-4444-8444-444444444444";
const SKILL = "55555555-5555-4555-8555-555555555555";
const MEMORY = "66666666-6666-4666-8666-666666666666";

function makeExecution(): Execution {
	return {
		personId: "person-1",
		workspaceId: "ws-1",
		goalId: "goal-1",
		grantRevision: "grant-1",
		executionId: "77777777-7777-4777-8777-777777777777",
		agentId: "88888888-8888-4888-8888-888888888888",
		agentRevision: "agent-rev-1",
		sourceId: null,
	};
}

function makeServices(overrides?: {
	workspace?: Partial<ReadServices["workspace"]>;
	memory?: Partial<ReadServices["memory"]>;
	skills?: Partial<ReadServices["skills"]>;
}) {
	const calls: { name: string; args: unknown[] }[] = [];
	const services: ReadServices = {
		workspace: {
			async projects(e) {
				calls.push({ name: "workspace.projects", args: [e] });
				return [{ projectId: PROJECT, name: "trip" }];
			},
			async history(...args) {
				const [, projectId] = args;
				calls.push({ name: "workspace.history", args });
				return [
					{
						projectId,
						fileId: FILE,
						revisionId: REVISION,
						baseId: null,
						path: "notes/plan.md",
						digest: digest("hello world\n"),
						size: 12,
						stagedAt: new Date("2026-12-16T10:00:00.000Z"),
						publishedAt: new Date("2026-12-16T10:01:00.000Z"),
						current: true,
						checks: ["lint"],
						provenance: {
							inputs: [],
							procedure: "import",
							assumptions: ["utf8"],
							limitations: [],
						},
					},
				];
			},
			async export(e, revisionId) {
				calls.push({ name: "workspace.export", args: [e, revisionId] });
				const content = Buffer.from("hello world\n", "utf8");
				return {
					revisionId,
					path: "notes/plan.md",
					digest: digest("hello world\n"),
					size: content.byteLength,
					content,
				};
			},
			...overrides?.workspace,
		},
		memory: {
			async payload(e, query) {
				calls.push({ name: "memory.payload", args: [e, query] });
				return {
					status: "found",
					kind: "data",
					more: false,
					items: [
						{
							revision: MEMORY,
							supersedes: null,
							parent: null,
							collection: "private",
							original: null,
							subject: "venue",
							assertion: "moved to North Hall",
							confidence: null,
							observedAt: new Date("2026-12-16T09:00:00.000Z"),
							expiresAt: new Date("2027-01-16T09:00:00.000Z"),
						},
					],
				};
			},
			...overrides?.memory,
		},
		skills: {
			async discover(e) {
				calls.push({ name: "skills.discover", args: [e] });
				return [
					{
						id: SKILL,
						subject: "itinerary-check",
						kind: "skill",
						required: ["workspace.read"],
					},
				];
			},
			async load(e, subject, run) {
				calls.push({ name: "skills.load", args: [e, subject, run] });
				return {
					version: SKILL,
					kind: "skill",
					advice: "Verify venue address before notifying.",
				};
			},
			...overrides?.skills,
		},
	};
	return { services, calls };
}

function getReader(
	map: ReturnType<typeof readers>,
	name: string,
): (input: string, operationId: string) => Promise<unknown> {
	const fn = map.get(name);
	if (!fn) throw new Error(`Missing reader ${name}`);
	return fn;
}

describe("apps/agent/reads", () => {
	test("registers exactly the six strict read adapters", () => {
		const { services } = makeServices();
		const map = readers(services, makeExecution());
		expect([...map.keys()]).toEqual([
			"workspace.projects",
			"workspace.history",
			"workspace.read",
			"memory.search",
			"skills.discover",
			"skills.load",
		]);
	});

	test("workspace.projects calls service fresh with cloned execution and returns JSON-safe data", async () => {
		let count = 0;
		const seen: Execution[] = [];
		const execution = makeExecution();
		const { services } = makeServices({
			workspace: {
				async projects(e) {
					seen.push(structuredClone(e));
					e.personId = "tampered-by-service";
					count++;
					return [{ projectId: PROJECT, name: `trip-${count}` }];
				},
			},
		});
		const map = readers(services, execution);
		execution.personId = "tampered-by-caller";

		const first = await getReader(map, "workspace.projects")("{}", OP);
		const second = await getReader(map, "workspace.projects")("{}", OP);

		expect(first).toEqual([{ projectId: PROJECT, name: "trip-1" }]);
		expect(second).toEqual([{ projectId: PROJECT, name: "trip-2" }]);
		expect(seen).toEqual([makeExecution(), makeExecution()]);
		expect(JSON.parse(JSON.stringify(first))).toEqual(first);
	});

	test("workspace.history handles optional search and normalizes dates to ISO strings", async () => {
		const { services, calls } = makeServices({
			workspace: {
				async history(...args) {
					const [, projectId] = args;
					calls.push({ name: "workspace.history", args });
					return [
						{
							projectId,
							fileId: FILE,
							revisionId: REVISION,
							baseId: null,
							path: "draft.txt",
							digest: "def456",
							size: 5,
							stagedAt: new Date("2026-12-16T10:00:00.000Z"),
							publishedAt: null,
							current: false,
							checks: null,
							provenance: {
								inputs: [REVISION],
								procedure: "stage",
								assumptions: [],
								limitations: ["draft"],
							},
						},
					];
				},
			},
		});
		const map = readers(services, makeExecution());
		const history = getReader(map, "workspace.history");

		const out1 = await history(JSON.stringify({ projectId: PROJECT }), OP);
		const out2 = await history(
			JSON.stringify({ projectId: PROJECT, search: "draft" }),
			OP,
		);
		await history(JSON.stringify({ projectId: PROJECT, search: "" }), OP);

		expect(calls[0].args).toEqual([makeExecution(), PROJECT]);
		expect(calls[1].args).toEqual([makeExecution(), PROJECT, "draft"]);
		expect(calls[2].args).toEqual([makeExecution(), PROJECT, ""]);
		expect(out1).toEqual([
			{
				projectId: PROJECT,
				fileId: FILE,
				revisionId: REVISION,
				baseId: null,
				path: "draft.txt",
				digest: "def456",
				size: 5,
				stagedAt: "2026-12-16T10:00:00.000Z",
				publishedAt: null,
				current: false,
				checks: null,
				provenance: {
					inputs: [REVISION],
					procedure: "stage",
					assumptions: [],
					limitations: ["draft"],
				},
			},
		]);
		expect(JSON.parse(JSON.stringify(out2))).toEqual(out2);
	});

	test("workspace.read canonicalizes the requested UUID before export", async () => {
		const { services, calls } = makeServices();
		const revisionId = "abcdefab-1234-4567-8901-abcdefabcdef";
		const read = getReader(
			readers(services, makeExecution()),
			"workspace.read",
		);
		expect(
			await read(JSON.stringify({ revisionId: revisionId.toUpperCase() }), OP),
		).toMatchObject({ revisionId });
		expect(calls[0].args[1]).toBe(revisionId);
	});

	test("workspace.read returns UTF-8 text, digest, revision and truncates cleanly on multi-byte boundaries", async () => {
		const small = makeServices();
		const smallOut = await getReader(
			readers(small.services, makeExecution()),
			"workspace.read",
		)(JSON.stringify({ revisionId: REVISION }), OP);
		expect(smallOut).toEqual({
			revisionId: REVISION,
			path: "notes/plan.md",
			digest: digest("hello world\n"),
			size: 12,
			text: "hello world\n",
			truncated: false,
		});
		expect(JSON.parse(JSON.stringify(smallOut))).toEqual(smallOut);

		// Place a 4-byte emoji right across the 32,768-byte boundary (32,766 + 4 = 32,770).
		const prefix = Buffer.alloc(32_766, 0x61); // 'a'
		const emoji = Buffer.from("😀", "utf8"); // 4 bytes: F0 9F 98 80
		const largeContent = Buffer.concat([prefix, emoji, Buffer.from("tail")]);
		const large = makeServices({
			workspace: {
				async export(_e, revisionId) {
					return {
						revisionId,
						path: "notes/large.md",
						digest: digest(largeContent),
						size: largeContent.byteLength,
						content: largeContent,
					};
				},
			},
		});
		const largeOut = (await getReader(
			readers(large.services, makeExecution()),
			"workspace.read",
		)(JSON.stringify({ revisionId: REVISION }), OP)) as Record<string, unknown>;

		expect(largeOut).toEqual({
			revisionId: REVISION,
			path: "notes/large.md",
			digest: digest(largeContent),
			size: largeContent.byteLength,
			text: "a".repeat(32_766),
			truncated: true,
		});
		expect((largeOut.text as string).includes("\uFFFD")).toBe(false);
	});

	test("workspace.read drops a character only when complete feedback exceeds the limit", async () => {
		const size = 32768;
		const path = "boundary.txt";
		const bytes = (value: unknown) =>
			Buffer.byteLength(serializeFeedback("workspace.read", OP, value));
		const metadata = {
			revisionId: REVISION,
			path,
			size,
			digest: "0".repeat(64),
			truncated: false,
		};
		const extra =
			MAX_RESULT_BYTES - bytes({ ...metadata, text: "a".repeat(size) });
		for (const overflow of [0, 1]) {
			const text = "\n".repeat(extra + overflow).padEnd(size, "a");
			const content = Buffer.from(text);
			const file = { ...metadata, digest: digest(content) };
			expect(bytes({ ...file, text })).toBe(MAX_RESULT_BYTES + overflow);
			const { services } = makeServices({
				workspace: {
					async export() {
						return { ...file, content };
					},
				},
			});
			const result = (await getReader(
				readers(services, makeExecution()),
				"workspace.read",
			)(JSON.stringify({ revisionId: REVISION }), OP)) as {
				text: string;
				truncated: boolean;
			};
			expect(result.truncated).toBe(overflow === 1);
			expect(result.text.length).toBe(size - overflow);
			expect(bytes(result)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		}
	});

	test("workspace.read preserves a leading UTF-8 byte-order mark in the verified text", async () => {
		const content = Buffer.from("\uFEFFitinerary");
		const { services } = makeServices({
			workspace: {
				async export(_e, revisionId) {
					return {
						revisionId,
						path: "plan.txt",
						digest: digest(content),
						size: content.length,
						content,
					};
				},
			},
		});
		const read = getReader(
			readers(services, makeExecution()),
			"workspace.read",
		);
		expect(
			await read(JSON.stringify({ revisionId: REVISION }), OP),
		).toMatchObject({
			text: content.toString(),
			size: content.length,
			digest: digest(content),
			truncated: false,
		});
	});

	test("workspace.read rejects non-UTF-8, NUL-containing, or torn-UTF-8 content", async () => {
		const cases = [
			Buffer.from([0xff, 0xfe, 0x00, 0x01]),
			Buffer.from("hello\0world", "utf8"),
			// A text prefix cannot establish that the whole revision is text.
			Buffer.concat([Buffer.alloc(32_770, 0x61), Buffer.from([0xff])]),
			Buffer.concat([Buffer.alloc(32_770, 0x61), Buffer.from([0])]),
			// Invalid continuation bytes right at the 32,768-byte boundary.
			Buffer.concat([
				Buffer.alloc(32_765, 0x61),
				Buffer.from([0x80, 0x80, 0x80, 0x80, 0x61]),
			]),
			// Incomplete 4-byte sequence at EOF crossing the 32,768-byte boundary.
			Buffer.concat([Buffer.alloc(32_767, 0x61), Buffer.from([0xf0, 0x9f])]),
		];
		for (const content of cases) {
			const { services } = makeServices({
				workspace: {
					async export(_e, revisionId) {
						return {
							revisionId,
							path: "blob.bin",
							digest: digest(content),
							size: content.byteLength,
							content,
						};
					},
				},
			});
			await expect(
				getReader(readers(services, makeExecution()), "workspace.read")(
					JSON.stringify({ revisionId: REVISION }),
					OP,
				),
			).rejects.toThrow("UTF-8");
		}
	});

	test("memory.search enforces exact mode, optional limit, ISO dates and typed statuses", async () => {
		const { services, calls } = makeServices();
		const search = getReader(
			readers(services, makeExecution()),
			"memory.search",
		);

		const found = await search(JSON.stringify({ text: "venue" }), OP);
		await search(JSON.stringify({ text: "", limit: 10 }), OP);

		expect(calls[0].args).toEqual([
			makeExecution(),
			{ text: "venue", mode: "exact" },
		]);
		expect(calls[1].args).toEqual([
			makeExecution(),
			{ text: "", mode: "exact", limit: 10 },
		]);
		expect(found).toEqual({
			status: "found",
			kind: "data",
			more: false,
			items: [
				{
					revision: MEMORY,
					supersedes: null,
					parent: null,
					collection: "private",
					original: null,
					subject: "venue",
					assertion: "moved to North Hall",
					confidence: null,
					observedAt: "2026-12-16T09:00:00.000Z",
					expiresAt: "2027-01-16T09:00:00.000Z",
				},
			],
		});
		expect(JSON.parse(JSON.stringify(found))).toEqual(found);

		const missing = makeServices({
			memory: {
				async payload() {
					return { status: "missing", kind: "data", more: false, items: [] };
				},
			},
		});
		const emptySearch = getReader(
			readers(missing.services, makeExecution()),
			"memory.search",
		);
		expect(await emptySearch(JSON.stringify({ text: "absent" }), OP)).toEqual({
			status: "missing",
			kind: "data",
			more: false,
			items: [],
		});

		const row = await services.memory.payload(makeExecution(), {
			text: "venue",
		});
		if (row.status !== "found") throw Error("Expected memory fixture");
		for (const status of ["contradictory", "missing"] as const) {
			const response = makeServices({
				memory: {
					async payload() {
						return { ...row, status };
					},
				},
			});
			const read = getReader(
				readers(response.services, makeExecution()),
				"memory.search",
			);
			const result = read(JSON.stringify({ text: "venue" }), OP);
			if (status === "missing")
				await expect(result).rejects.toThrow("Invalid memory payload");
			else expect(await result).toMatchObject({ status, kind: "data" });
		}

		for (const status of ["unavailable", "failed"] as const) {
			const nonData = makeServices({
				memory: {
					async payload() {
						return { status };
					},
				},
			});
			const out = await getReader(
				readers(nonData.services, makeExecution()),
				"memory.search",
			)(JSON.stringify({ text: "venue" }), OP);
			expect(out).toEqual({ status });
		}
	});

	test("skills.discover and skills.load bind trusted operationId as run UUID", async () => {
		const { services, calls } = makeServices();
		const map = readers(services, makeExecution());

		const discovered = await getReader(map, "skills.discover")("{}", OP);
		expect(discovered).toEqual([
			{
				id: SKILL,
				subject: "itinerary-check",
				kind: "skill",
				required: ["workspace.read"],
			},
		]);

		const loaded = await getReader(map, "skills.load")(
			JSON.stringify({ subject: "itinerary-check" }),
			OP,
		);
		expect(loaded).toEqual({
			version: SKILL,
			kind: "skill",
			advice: "Verify venue address before notifying.",
		});
		expect(calls[1].args).toEqual([makeExecution(), "itinerary-check", OP]);

		const missing = makeServices({
			skills: {
				async load() {
					return null;
				},
			},
		});
		expect(
			await getReader(
				readers(missing.services, makeExecution()),
				"skills.load",
			)(JSON.stringify({ subject: "unknown" }), OP),
		).toBeNull();
	});

	test("rejects malformed JSON, extra/authority fields, invalid bounds and never calls services", async () => {
		const { services, calls } = makeServices();
		const map = readers(services, makeExecution());

		const badCalls: [string, string, string][] = [
			// Malformed JSON and non-objects
			["workspace.projects", "", OP],
			["workspace.projects", "{bad", OP],
			["workspace.projects", "null", OP],
			["workspace.projects", "[]", OP],
			["workspace.projects", '"ok"', OP],
			["workspace.projects", "123", OP],
			["workspace.projects", `{"a":"${"x".repeat(5000)}"}`, OP],
			// Extra and authority-spoofing fields across all tools
			["workspace.projects", '{"personId":"p2"}', OP],
			["workspace.projects", '{"workspaceId":"w2"}', OP],
			["workspace.projects", '{"__proto__":{}}', OP],
			[
				"workspace.history",
				JSON.stringify({ projectId: PROJECT, goalId: "g2" }),
				OP,
			],
			[
				"workspace.history",
				JSON.stringify({ projectId: PROJECT, agentId: "a2" }),
				OP,
			],
			[
				"workspace.read",
				JSON.stringify({ revisionId: REVISION, execution: makeExecution() }),
				OP,
			],
			[
				"memory.search",
				JSON.stringify({ text: "venue", mode: "semantic" }),
				OP,
			],
			["memory.search", JSON.stringify({ text: "venue", mode: "exact" }), OP],
			["memory.search", JSON.stringify({ text: "venue", sourceId: "src" }), OP],
			["skills.discover", '{"agentRevision":"r2"}', OP],
			[
				"skills.load",
				JSON.stringify({ subject: "itinerary-check", run: REVISION }),
				OP,
			],
			[
				"skills.load",
				JSON.stringify({ subject: "itinerary-check", operationId: REVISION }),
				OP,
			],
			// Invalid field values and bounds
			["workspace.history", "{}", OP],
			["workspace.history", JSON.stringify({ projectId: "not-a-uuid" }), OP],
			[
				"workspace.history",
				JSON.stringify({ projectId: PROJECT, search: null }),
				OP,
			],
			[
				"workspace.history",
				JSON.stringify({ projectId: PROJECT, search: "   " }),
				OP,
			],
			[
				"workspace.history",
				JSON.stringify({ projectId: PROJECT, search: "x".repeat(1025) }),
				OP,
			],
			["workspace.read", "{}", OP],
			["workspace.read", JSON.stringify({ revisionId: "bad" }), OP],
			["memory.search", "{}", OP],
			["memory.search", JSON.stringify({ text: "   " }), OP],
			["memory.search", JSON.stringify({ text: "x".repeat(1025) }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: 0 }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: -1 }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: 1.5 }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: 51 }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: null }), OP],
			["memory.search", JSON.stringify({ text: "ok", limit: "5" }), OP],
			["skills.load", "{}", OP],
			["skills.load", JSON.stringify({ subject: "" }), OP],
			["skills.load", JSON.stringify({ subject: "   " }), OP],
			["skills.load", JSON.stringify({ subject: "x".repeat(1025) }), OP],
			// NUL and unpaired surrogates (JSON-escaped and raw)
			["memory.search", String.raw`{"text":"hi\u0000there"}`, OP],
			["memory.search", String.raw`{"text":"bad\uD800surrogate"}`, OP],
			["skills.load", String.raw`{"subject":"bad\u0000"}`, OP],
			["memory.search", '{"text":"raw\0nul"}', OP],
			// Invalid operationId (including non-UUID on skills.load)
			["workspace.projects", "{}", ""],
			["workspace.projects", "{}", "   "],
			["workspace.projects", "{}", "bad\0op"],
			["skills.load", JSON.stringify({ subject: "itinerary-check" }), "op-1"],
		];

		for (const [name, input, op] of badCalls) {
			await expect(getReader(map, name)(input, op)).rejects.toThrow();
		}
		expect(calls).toEqual([]);
	});

	test("propagates service errors instead of wrapping raw errors in outputs", async () => {
		const { services } = makeServices({
			workspace: {
				async projects() {
					throw new WorkspaceAccessDenied("Workspace access denied");
				},
				async history() {
					throw new Error("db timeout");
				},
				async export() {
					throw new WorkspaceAccessDenied("Workspace access denied");
				},
			},
			memory: {
				async payload() {
					throw new Error("memory failure");
				},
			},
			skills: {
				async discover() {
					throw new Error("Private learning denied");
				},
				async load() {
					throw new Error("Private learning denied");
				},
			},
		});
		const map = readers(services, makeExecution());

		await expect(
			getReader(map, "workspace.projects")("{}", OP),
		).rejects.toThrow("Workspace access denied");
		await expect(
			getReader(map, "workspace.history")(
				JSON.stringify({ projectId: PROJECT }),
				OP,
			),
		).rejects.toThrow("db timeout");
		await expect(
			getReader(map, "workspace.read")(
				JSON.stringify({ revisionId: REVISION }),
				OP,
			),
		).rejects.toThrow("Workspace access denied");
		await expect(
			getReader(map, "memory.search")(JSON.stringify({ text: "venue" }), OP),
		).rejects.toThrow("memory failure");
		await expect(getReader(map, "skills.discover")("{}", OP)).rejects.toThrow(
			"Private learning denied",
		);
		await expect(
			getReader(map, "skills.load")(
				JSON.stringify({ subject: "itinerary-check" }),
				OP,
			),
		).rejects.toThrow("Private learning denied");
	});
});
