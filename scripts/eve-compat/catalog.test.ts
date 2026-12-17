import { describe, expect, test } from "bun:test";
import { type Fixture, withFixture } from "../../apps/agent/fixture";
import { MAX_RESULT_BYTES } from "../../apps/agent/reads";
import type { Authority, Execution } from "../../packages/identity";
import { digest } from "../../packages/sandbox";
import { provision, withdrawFiles } from "./artifact";
import {
	authorizedExpiry,
	CATALOG_NAMES,
	type Catalog,
	CatalogAccessDenied,
	type CatalogFixture,
	type CatalogName,
	type CatalogReceipt,
	createCatalog,
} from "./catalog";
import { authorizedResponse } from "./private";

const REVISION_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const FILE_ID = "33333333-3333-4333-8333-333333333333";
const MEMORY_ID = "44444444-4444-4444-8444-444444444444";
const SKILL_ID = "55555555-5555-4555-8555-555555555555";
const DIRECT_EXECUTION_ID = "66666666-6666-4666-8666-666666666666";
const SOURCE_EXECUTION_ID = "77777777-7777-4777-8777-777777777777";
const AGENT_ID = "88888888-8888-4888-8888-888888888888";

const SYNTHETIC_TEXT = "Synthetic itinerary: Venue Hall B, 09:00 UTC.\n";
const SKILL_SUBJECT = "Verify workspace digest";
const SKILL_ADVICE =
	"Read the published workspace revision and confirm the digest before reporting.";
const CANARY = `synthetic-secret-${crypto.randomUUID()}`;

// Compile-time check that a real Fixture from apps/agent/fixture is accepted.
const _fixtureSignatureCheck: (
	f: Fixture,
	source: Execution,
	signal: AbortSignal,
) => Catalog = createCatalog;
void _fixtureSignatureCheck;

interface HarnessOptions {
	now?: number;
	expiresAt?: number;
	workspaceExport?: CatalogFixture["workspace"]["export"];
	memoryPayload?: CatalogFixture["memory"]["payload"];
	skillsDiscover?: CatalogFixture["skills"]["discover"];
	skillsLoad?: CatalogFixture["skills"]["load"];
}

function makeHarness(options: HarnessOptions = {}) {
	let clock = options.now ?? 1_000;
	const defaultExpiry = options.expiresAt ?? clock + 60_000;
	const direct: Execution = {
		personId: "person-synthetic",
		workspaceId: "workspace-synthetic",
		goalId: "goal-synthetic",
		grantRevision: "rev-root-1",
		executionId: DIRECT_EXECUTION_ID,
		agentId: AGENT_ID,
		agentRevision: "agent-rev-1",
		sourceId: null,
	};
	const source: Execution = {
		...direct,
		executionId: SOURCE_EXECUTION_ID,
		grantRevision: `${direct.grantRevision}/rev-source-1`,
		sourceId: "catalog-source",
	};

	const state = {
		directAuthority: {
			work: true,
			initiative: true,
			notify: false,
			state: "active",
			paused: false,
			role: "owner",
			expiresAt: new Date(defaultExpiry),
		} as Authority | null,
		sourceAuthority: {
			work: true,
			initiative: true,
			notify: false,
			state: "active",
			paused: false,
			role: "owner",
			expiresAt: new Date(defaultExpiry),
		} as Authority | null,
		identityOutage: false,
		rechecks: [] as Execution[],
		adapterCalls: [] as { name: string; args: unknown[] }[],
	};

	const content = Buffer.from(SYNTHETIC_TEXT, "utf8");
	const fixture: CatalogFixture = {
		execution: direct,
		revisionId: REVISION_ID,
		skillSubject: SKILL_SUBJECT,
		identity: {
			async recheck(execution) {
				state.rechecks.push(structuredClone(execution));
				if (state.identityOutage) throw new Error(`db outage ${CANARY}`);
				if (execution.sourceId === null) {
					return state.directAuthority
						? {
								...state.directAuthority,
								expiresAt: new Date(state.directAuthority.expiresAt.getTime()),
							}
						: null;
				}
				return state.sourceAuthority
					? {
							...state.sourceAuthority,
							expiresAt: new Date(state.sourceAuthority.expiresAt.getTime()),
						}
					: null;
			},
		},
		workspace: {
			async projects() {
				state.adapterCalls.push({ name: "workspace.projects", args: [] });
				return [{ projectId: PROJECT_ID, name: "trip" }];
			},
			async history() {
				state.adapterCalls.push({ name: "workspace.history", args: [] });
				return [];
			},
			export:
				options.workspaceExport ??
				(async (execution, revisionId) => {
					state.adapterCalls.push({
						name: "workspace.export",
						args: [execution, revisionId],
					});
					return {
						projectId: PROJECT_ID,
						fileId: FILE_ID,
						revisionId,
						baseId: null,
						path: "itinerary.txt",
						digest: digest(content),
						size: content.byteLength,
						stagedAt: new Date("2026-12-16T08:00:00.000Z"),
						publishedAt: new Date("2026-12-16T08:01:00.000Z"),
						current: true,
						checks: ["synthetic-seed"],
						provenance: {
							inputs: [],
							procedure: "synthetic",
							assumptions: [],
							limitations: [],
						},
						content,
					};
				}),
		},
		memory: {
			payload:
				options.memoryPayload ??
				(async (execution, query) => {
					state.adapterCalls.push({
						name: "memory.payload",
						args: [execution, query],
					});
					return {
						kind: "data",
						status: "found",
						more: false,
						items: [
							{
								revision: MEMORY_ID,
								supersedes: null,
								parent: null,
								collection: "project",
								original: REVISION_ID,
								subject: "Itinerary venue",
								assertion: "Saved itinerary lists Venue Hall B at 09:00 UTC.",
								confidence: null,
								observedAt: new Date("2026-12-16T08:05:00.000Z"),
								expiresAt: new Date("2026-12-17T08:05:00.000Z"),
							},
						],
					};
				}),
		},
		skills: {
			discover:
				options.skillsDiscover ??
				(async (execution) => {
					state.adapterCalls.push({
						name: "skills.discover",
						args: [execution],
					});
					return [
						{
							id: SKILL_ID,
							subject: SKILL_SUBJECT,
							kind: "skill",
							required: ["workspace.read", "memory.search"],
						},
					];
				}),
			load:
				options.skillsLoad ??
				(async (execution, subject, operationId) => {
					state.adapterCalls.push({
						name: "skills.load",
						args: [execution, subject, operationId],
					});
					return {
						version: SKILL_ID,
						kind: "skill",
						advice: SKILL_ADVICE,
					};
				}),
		},
	};

	const controller = new AbortController();
	const now = () => clock;
	const advance = (ms: number) => {
		clock += ms;
	};
	const catalog = createCatalog(fixture, source, controller.signal, now);
	return { fixture, direct, source, state, controller, catalog, now, advance };
}

function handleFor(
	entries: readonly { name: CatalogName; handle: string }[],
	name: CatalogName,
) {
	const entry = entries.find((item) => item.name === name);
	if (!entry) throw new Error(`Missing catalog entry: ${name}`);
	return entry.handle;
}

describe("eve-compat dynamic catalog", () => {
	test("lists fixed read-only capabilities, executes bound reads and records sanitized receipts", async () => {
		const { catalog, state, fixture, direct, source } = makeHarness();
		const entries = await catalog.list();
		expect(entries.map((entry) => entry.name)).toEqual([...CATALOG_NAMES]);
		expect(new Set(entries.map((entry) => entry.handle)).size).toBe(4);
		expect(state.adapterCalls).toHaveLength(0);

		// Post-construction mutation of caller inputs must not alter bound scope or inputs.
		fixture.execution.personId = "mutated-person";
		fixture.revisionId = "99999999-9999-4999-8999-999999999999";
		fixture.skillSubject = "mutated-subject";

		const workspaceResult = await catalog.read(
			handleFor(entries, "workspace.read"),
		);
		expect(workspaceResult).toEqual({
			revisionId: REVISION_ID,
			path: "itinerary.txt",
			digest: digest(SYNTHETIC_TEXT),
			size: Buffer.byteLength(SYNTHETIC_TEXT),
			text: SYNTHETIC_TEXT,
			truncated: false,
		});

		// Arbitrary extra arguments at runtime are ignored.
		const memoryResult = await (
			catalog.read as (...args: unknown[]) => Promise<unknown>
		)(handleFor(entries, "memory.search"), { text: "other", limit: 1 });
		expect(memoryResult).toEqual({
			status: "found",
			kind: "data",
			more: false,
			items: [
				{
					revision: MEMORY_ID,
					supersedes: null,
					parent: null,
					collection: "project",
					original: REVISION_ID,
					subject: "Itinerary venue",
					assertion: "Saved itinerary lists Venue Hall B at 09:00 UTC.",
					confidence: null,
					observedAt: "2026-12-16T08:05:00.000Z",
					expiresAt: "2026-12-17T08:05:00.000Z",
				},
			],
		});

		const discoverResult = await catalog.read(
			handleFor(entries, "skills.discover"),
		);
		expect(discoverResult).toEqual([
			{
				id: SKILL_ID,
				subject: SKILL_SUBJECT,
				kind: "skill",
				required: ["workspace.read", "memory.search"],
			},
		]);

		const loadResult = await catalog.read(handleFor(entries, "skills.load"));
		expect(loadResult).toEqual({
			version: SKILL_ID,
			kind: "skill",
			advice: SKILL_ADVICE,
		});

		expect(state.adapterCalls.map((call) => call.name)).toEqual([
			"workspace.export",
			"memory.payload",
			"skills.discover",
			"skills.load",
		]);
		expect(state.adapterCalls[0].args[1]).toBe(REVISION_ID);
		expect(state.adapterCalls[1].args[1]).toEqual({
			text: "itinerary",
			mode: "exact",
		});
		expect(state.adapterCalls[3].args[1]).toBe(SKILL_SUBJECT);
		expect((state.adapterCalls[0].args[0] as Execution).personId).toBe(
			"person-synthetic",
		);
		expect(state.adapterCalls[0].args[0]).toEqual(source);
		for (const call of state.adapterCalls.slice(1))
			expect((call.args[0] as Execution).executionId).toBe(direct.executionId);

		const receipts = catalog.receipts();
		expect(receipts).toHaveLength(4);
		expect(receipts.map((r) => [r.name, r.operation, r.outcome])).toEqual([
			["workspace.read", "connector.read", "completed"],
			["memory.search", "connector.read", "completed"],
			["skills.discover", "connector.read", "completed"],
			["skills.load", "connector.read", "completed"],
		]);

		const serializedReceipts = JSON.stringify(receipts);
		for (const entry of entries) {
			expect(serializedReceipts).not.toContain(entry.handle);
		}
		for (const secret of [
			SYNTHETIC_TEXT,
			SKILL_ADVICE,
			"person-synthetic",
			"workspace-synthetic",
			"goal-synthetic",
			"catalog-source",
			DIRECT_EXECUTION_ID,
			SOURCE_EXECUTION_ID,
			REVISION_ID,
		]) {
			expect(serializedReceipts).not.toContain(secret);
		}
	});

	test("supports null JSON-safe result from skills.load", async () => {
		const { catalog } = makeHarness({
			skillsLoad: async () => null,
		});
		const entries = await catalog.list();
		const result = await catalog.read(handleFor(entries, "skills.load"));
		expect(result).toBeNull();
		expect(catalog.receipts()).toHaveLength(1);
		expect(catalog.receipts()[0].outcome).toBe("completed");
	});

	test("rejects mismatched or non-source execution scopes at construction", () => {
		const { fixture, source, controller } = makeHarness();
		const badCases: Array<[CatalogFixture, Execution]> = [
			[fixture, { ...source, sourceId: null }],
			[fixture, { ...source, sourceId: "   " }],
			[fixture, { ...source, personId: "other-person" }],
			[fixture, { ...source, workspaceId: "other-workspace" }],
			[fixture, { ...source, goalId: "other-goal" }],
			[fixture, { ...source, agentId: "99999999-9999-4999-8999-999999999999" }],
			[fixture, { ...source, agentRevision: "agent-rev-2" }],
			[fixture, { ...source, grantRevision: "unrelated-rev/1" }],
			[fixture, { ...source, executionId: fixture.execution.executionId }],
			[
				{
					...fixture,
					execution: { ...fixture.execution, sourceId: "already-sourced" },
				},
				source,
			],
		];

		for (const [f, s] of badCases) {
			expect(() => createCatalog(f, s, controller.signal)).toThrow(
				"Invalid catalog scope",
			);
		}
	});

	test("withdrawal clears list and rejects stale handles before adapter even if restored", async () => {
		const { catalog, state } = makeHarness();
		const first = await catalog.list();
		expect(first).toHaveLength(4);

		// Withdraw source authority and re-list.
		state.sourceAuthority = null;
		expect(await catalog.list()).toEqual([]);

		// Even if authority is restored later, old handles remain permanently stale.
		state.sourceAuthority = {
			work: true,
			initiative: true,
			notify: false,
			state: "active",
			paused: false,
			role: "owner",
			expiresAt: new Date(61_000),
		};

		for (const entry of first) {
			await expect(catalog.read(entry.handle)).rejects.toThrow(
				CatalogAccessDenied,
			);
		}
		expect(state.adapterCalls).toHaveLength(0);
		expect(catalog.receipts()).toHaveLength(first.length);
		expect(catalog.receipts().every((r) => r.outcome === "denied")).toBe(true);
		expect(catalog.receipts().every((r) => r.name === null)).toBe(true);

		// Fresh list after restoration issues working handles.
		const second = await catalog.list();
		expect(second).toHaveLength(4);
		expect(
			await catalog.read(handleFor(second, "skills.discover")),
		).toHaveLength(1);
	});

	test("concurrent reads keep each result paired with its own broker receipt", async () => {
		const { catalog } = makeHarness();
		const entries = await catalog.list();
		const [memory, file] = await Promise.all([
			catalog.readWithReceipt(handleFor(entries, "memory.search")),
			catalog.readWithReceipt(handleFor(entries, "workspace.read")),
		]);
		expect(memory.value).toMatchObject({ status: "found" });
		expect(file.value).toMatchObject({ revisionId: REVISION_ID });
		expect(memory.receipt.name).toBe("memory.search");
		expect(file.receipt.name).toBe("workspace.read");
		expect(memory.receipt.id).not.toBe(file.receipt.id);
		expect(catalog.receipts()).toHaveLength(2);
		for (const { receipt } of [memory, file]) {
			expect(receipt.outcome).toBe("completed");
			expect(catalog.receipts()).toContainEqual(receipt);
		}
	});

	test("empty projections recheck both grants independently without issuing handles", async () => {
		const { catalog, state } = makeHarness();
		const live = state.sourceAuthority;
		state.sourceAuthority = null;
		expect(await catalog.list()).toEqual([]);
		state.rechecks.length = 0;
		expect(await Promise.all([catalog.current(), catalog.current()])).toEqual([
			[],
			[],
		]);
		expect(state.rechecks.filter((e) => e.sourceId !== null)).toHaveLength(2);
		expect(state.rechecks.filter((e) => e.sourceId === null)).toHaveLength(2);
		state.sourceAuthority = live;
		expect(await catalog.current()).toEqual([]);
		expect(await catalog.list()).toHaveLength(CATALOG_NAMES.length);
	});

	test("concurrent projections preserve the handles until authority shrinks", async () => {
		const { catalog, state } = makeHarness();
		const issued = await catalog.list();
		const projections = await Promise.all([
			catalog.current(),
			catalog.current(),
		]);
		expect(projections).toEqual([issued, issued]);
		for (const entries of [issued, ...projections]) {
			expect(entries).toHaveLength(CATALOG_NAMES.length);
			expect(entries.every((entry) => Object.isFrozen(entry))).toBe(true);
		}
		if (!state.sourceAuthority) throw Error("Missing control");
		state.sourceAuthority.expiresAt = new Date(60000);
		expect(await catalog.current()).toEqual([]);
		await expect(catalog.read(issued[0].handle)).rejects.toThrow(
			CatalogAccessDenied,
		);
		expect(state.adapterCalls).toHaveLength(0);
	});

	test("identity outage denies reads without leaking errors and requires fresh issuance", async () => {
		const { catalog, state } = makeHarness();
		const entries = await catalog.list();
		const handle = handleFor(entries, "memory.search");
		state.identityOutage = true;
		const error = await catalog.read(handle).catch((caught) => caught);
		expect(error).toBeInstanceOf(CatalogAccessDenied);
		expect(error.message).toBe("Catalog read denied");
		expect(String(error)).not.toContain(CANARY);
		expect(catalog.receipts()[0]).toMatchObject({
			name: "memory.search",
			outcome: "revoked",
		});
		expect(await catalog.list()).toEqual([]);
		state.identityOutage = false;
		await expect(catalog.read(handle)).rejects.toThrow(CatalogAccessDenied);
		expect(state.adapterCalls).toHaveLength(0);
		const fresh = handleFor(await catalog.list(), "memory.search");
		expect(await catalog.read(fresh)).toMatchObject({ status: "found" });
		expect(state.adapterCalls).toHaveLength(1);
		expect(JSON.stringify(catalog.receipts())).not.toContain(CANARY);
	});

	test("withdrawing direct or source authority before read rejects before adapter and invalidates sibling handles", async () => {
		const { catalog, state } = makeHarness();
		const entries = await catalog.list();
		const workspaceHandle = handleFor(entries, "workspace.read");
		const memoryHandle = handleFor(entries, "memory.search");

		// Revoke direct execution authority without re-listing.
		if (state.directAuthority) {
			state.directAuthority = { ...state.directAuthority, work: false };
		}

		await expect(catalog.read(workspaceHandle)).rejects.toThrow(
			CatalogAccessDenied,
		);
		expect(state.adapterCalls).toHaveLength(0);
		expect(catalog.receipts()[0]).toMatchObject({
			name: "workspace.read",
			operation: "connector.read",
			outcome: "revoked",
		});

		// Restoring authority must not revive sibling handles from the revoked epoch.
		if (state.directAuthority) {
			state.directAuthority = { ...state.directAuthority, work: true };
		}
		await expect(catalog.read(memoryHandle)).rejects.toThrow(
			CatalogAccessDenied,
		);
		expect(state.adapterCalls).toHaveLength(0);
		expect(catalog.receipts()[1]).toMatchObject({
			name: null,
			operation: null,
			outcome: "denied",
		});
	});

	test("re-listing rotates handles and rejects superseded handles before adapter", async () => {
		const { catalog, state } = makeHarness();
		const first = await catalog.list();
		const second = await catalog.list();

		expect(first[0].handle).not.toBe(second[0].handle);

		await expect(
			catalog.read(handleFor(first, "workspace.read")),
		).rejects.toThrow(CatalogAccessDenied);
		expect(state.adapterCalls).toHaveLength(0);

		const result = await catalog.read(handleFor(second, "workspace.read"));
		expect(result).toMatchObject({ revisionId: REVISION_ID });
		expect(state.adapterCalls).toHaveLength(1);
	});

	test("invalid clocks cannot issue, retain or use handles", async () => {
		for (const invalid of [
			Number.NaN,
			-Infinity,
			Infinity,
			0.5,
			Number.MIN_SAFE_INTEGER - 1,
			-8_640_000_000_000_001,
			8_640_000_000_000_001,
		]) {
			const { catalog, state, advance, now } = makeHarness();
			const entries = await catalog.list();
			expect(entries).toHaveLength(4);
			advance(invalid - now());
			if (!state.sourceAuthority) throw Error("Missing source grant");
			expect(
				authorizedExpiry(
					{ ...state.sourceAuthority, expiresAt: new Date(0) },
					now,
				),
			).toBeNull();
			expect(await catalog.current()).toEqual([]);
			await expect(
				catalog.read(handleFor(entries, "memory.search")),
			).rejects.toThrow(CatalogAccessDenied);
			expect(await catalog.list()).toEqual([]);
			expect(state.adapterCalls).toHaveLength(0);
		}
	});

	test("expiry rejects before adapter and clears list", async () => {
		const { catalog, state, advance } = makeHarness({
			now: 1_000,
			expiresAt: 5_000,
		});
		const entries = await catalog.list();
		expect(entries).toHaveLength(4);

		advance(4_000);
		await expect(
			catalog.read(handleFor(entries, "memory.search")),
		).rejects.toThrow(CatalogAccessDenied);
		expect(state.adapterCalls).toHaveLength(0);
		expect(catalog.receipts()[0]).toMatchObject({
			name: "memory.search",
			operation: "connector.read",
			outcome: "expired",
		});
		expect(await catalog.list()).toEqual([]);
	});

	test("abort signal revokes handles before adapter and clears list", async () => {
		const { catalog, state, controller } = makeHarness();
		const entries = await catalog.list();
		expect(entries).toHaveLength(4);

		controller.abort();
		expect(await catalog.list()).toEqual([]);
		await expect(
			catalog.read(handleFor(entries, "skills.load")),
		).rejects.toThrow(CatalogAccessDenied);
		expect(state.adapterCalls).toHaveLength(0);
	});

	test("in-flight revocation withholds private payload and returns generic denial", async () => {
		let revokeInFlight: (() => void) | undefined;
		const { catalog, state } = makeHarness({
			workspaceExport: async (execution, revisionId) => {
				state.adapterCalls.push({
					name: "workspace.export",
					args: [execution, revisionId],
				});
				revokeInFlight?.();
				const content = Buffer.from(SYNTHETIC_TEXT, "utf8");
				return {
					projectId: PROJECT_ID,
					fileId: FILE_ID,
					revisionId,
					baseId: null,
					path: "itinerary.txt",
					digest: digest(content),
					size: content.byteLength,
					stagedAt: new Date("2026-12-16T08:00:00.000Z"),
					publishedAt: new Date("2026-12-16T08:01:00.000Z"),
					current: true,
					checks: ["synthetic-seed"],
					provenance: {
						inputs: [],
						procedure: "synthetic",
						assumptions: [],
						limitations: [],
					},
					content,
				};
			},
		});

		const entries = await catalog.list();
		revokeInFlight = () => {
			if (state.sourceAuthority) {
				state.sourceAuthority = { ...state.sourceAuthority, paused: true };
			}
		};

		await expect(
			catalog.read(handleFor(entries, "workspace.read")),
		).rejects.toThrow("Catalog read denied");
		expect(state.adapterCalls).toHaveLength(1);
		expect(catalog.receipts()[0]).toMatchObject({
			name: "workspace.read",
			operation: "connector.read",
			outcome: "revoked",
		});
		expect(JSON.stringify(catalog.receipts())).not.toContain(SYNTHETIC_TEXT);
	});

	test("concurrent list() superseding an in-flight read does not clear the new epoch", async () => {
		let releaseRead: (() => void) | undefined;
		let readStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			readStarted = resolve;
		});

		const { catalog } = makeHarness({
			skillsDiscover: async () => {
				readStarted?.();
				await new Promise<void>((resolve) => {
					releaseRead = resolve;
				});
				return [
					{
						id: SKILL_ID,
						subject: SKILL_SUBJECT,
						kind: "skill",
						required: [],
					},
				];
			},
		});

		const first = await catalog.list();
		const inFlight = catalog.read(handleFor(first, "skills.discover"));
		await started;

		// New list supersedes epoch 1 while epoch 1 read is still in flight.
		const second = await catalog.list();
		expect(second).toHaveLength(4);

		releaseRead?.();
		await expect(inFlight).rejects.toThrow(CatalogAccessDenied);

		// Epoch 2 handles must remain active and usable.
		const loaded = await catalog.read(handleFor(second, "skills.load"));
		expect(loaded).toEqual({
			version: SKILL_ID,
			kind: "skill",
			advice: SKILL_ADVICE,
		});
	});

	test("unknown, malformed and failing reads throw generic denial without leaking secrets", async () => {
		const { catalog, state } = makeHarness({
			skillsLoad: async () => {
				throw new Error(`internal failure containing ${CANARY}`);
			},
		});
		const entries = await catalog.list();

		for (const badHandle of [
			`unknown-${CANARY}`,
			"",
			123 as unknown as string,
		]) {
			const error = await catalog.read(badHandle).catch((caught) => caught);
			expect(error).toBeInstanceOf(CatalogAccessDenied);
			expect(error.message).toBe("Catalog read denied");
			expect(String(error)).not.toContain(CANARY);
		}
		expect(state.adapterCalls).toHaveLength(0);

		const adapterError = await catalog
			.read(handleFor(entries, "skills.load"))
			.catch((caught) => caught);
		expect(adapterError).toBeInstanceOf(CatalogAccessDenied);
		expect(adapterError.message).toBe("Catalog read denied");
		expect(String(adapterError)).not.toContain(CANARY);

		const receipts = catalog.receipts();
		expect(receipts.map((r) => r.outcome)).toEqual([
			"denied",
			"denied",
			"denied",
			"failed",
		]);
		expect(JSON.stringify(receipts)).not.toContain(CANARY);
	});

	test("rejects oversized or non-JSON-safe results and bounds workspace.read output", async () => {
		const oversized = makeHarness({
			skillsLoad: async () => ({
				version: SKILL_ID,
				kind: "skill",
				advice: "x".repeat(MAX_RESULT_BYTES + 1024),
			}),
		});
		const oversizedEntries = await oversized.catalog.list();
		await expect(
			oversized.catalog.read(handleFor(oversizedEntries, "skills.load")),
		).rejects.toThrow(CatalogAccessDenied);
		expect(oversized.catalog.receipts()[0].outcome).toBe("failed");

		const invalidChars = makeHarness({
			skillsLoad: async () => ({
				version: SKILL_ID,
				kind: "skill",
				advice: "contains\0nul",
			}),
		});
		const invalidEntries = await invalidChars.catalog.list();
		await expect(
			invalidChars.catalog.read(handleFor(invalidEntries, "skills.load")),
		).rejects.toThrow(CatalogAccessDenied);
		expect(invalidChars.catalog.receipts()[0].outcome).toBe("failed");

		// Large valid workspace UTF-8 file is bounded/truncated by apps/agent/reads.
		const largeBytes = Buffer.from("a".repeat(40_000), "utf8");
		const bounded = makeHarness({
			workspaceExport: async (_, revisionId) => ({
				projectId: PROJECT_ID,
				fileId: FILE_ID,
				revisionId,
				baseId: null,
				path: "large.txt",
				digest: digest(largeBytes),
				size: largeBytes.byteLength,
				stagedAt: new Date("2026-12-16T08:00:00.000Z"),
				publishedAt: new Date("2026-12-16T08:01:00.000Z"),
				current: true,
				checks: [],
				provenance: {
					inputs: [],
					procedure: "synthetic",
					assumptions: [],
					limitations: [],
				},
				content: largeBytes,
			}),
		});
		const boundedEntries = await bounded.catalog.list();
		const preview = (await bounded.catalog.read(
			handleFor(boundedEntries, "workspace.read"),
		)) as { truncated: boolean; text: string };
		expect(preview.truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
	});

	test("completed receipts are named from their first visible snapshot", async () => {
		const { catalog } = makeHarness();
		const entries = await catalog.list();
		const read = catalog.readWithReceipt(handleFor(entries, "workspace.read"));
		let first: CatalogReceipt | undefined;
		for (let i = 0; i < 100 && !first; i++) {
			await Promise.resolve();
			first = catalog.receipts()[0];
		}
		const { receipt } = await read;
		expect(receipt.name).toBe("workspace.read");
		expect(first).toEqual(receipt);
	});

	test("receipts snapshot is immutable and detached from internal log", async () => {
		const { catalog } = makeHarness();
		const entries = await catalog.list();
		await catalog.read(handleFor(entries, "skills.discover"));

		const firstSnapshot = catalog.receipts();
		expect(firstSnapshot).toHaveLength(1);
		expect(Object.isFrozen(firstSnapshot[0])).toBe(true);

		(firstSnapshot as unknown[]).push({ forged: true });
		expect(catalog.receipts()).toHaveLength(1);
	});
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"withdrawal at export stops workspace bytes at storage while direct access stays live",
	async () => {
		await withFixture(async (f) => {
			const source = await provision(f);
			const stop = new AbortController();
			const reopen = f.workspace.export;
			let attempts = 0;
			let returned = false;
			f.workspace.export = async (e, id) => {
				attempts++;
				await withdrawFiles(f);
				const file = await reopen(e, id);
				returned = true;
				return file;
			};
			try {
				const catalog = createCatalog(f, source, stop.signal);
				const handle = handleFor(await catalog.list(), "workspace.read");
				await expect(catalog.read(handle)).rejects.toThrow(CatalogAccessDenied);
				expect(attempts).toBe(1);
				expect(returned).toBe(false);
				expect((await reopen(f.execution, f.revisionId)).digest).toBe(f.sha256);
			} finally {
				stop.abort();
			}
		});
	},
);
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"a live broker handle detects storage withdrawal without discovery or prior invalidation",
	async () => {
		await withFixture(async (f) => {
			await f.db`insert into identity_workspace(workspace_id,work,notify,initiative) values('other',true,false,true)`;
			await f.db`insert into identity_member(person_id,workspace_id,role) values('owner','other','owner')`;
			await f.db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
                values('owner','other','goal',true,false,true,now()+interval '1 day')`;
			await f.db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values('owner','other','goal','files')`;
			const source = await provision(f);
			const [count] =
				await f.db`select count(*)::int as total from identity_execution where workspace_id='other'`;
			expect(count.total).toBe(0);

			const stop = new AbortController();
			try {
				const catalog = createCatalog(f, source, stop.signal);
				const entries = await catalog.list();
				const handle = handleFor(entries, "workspace.read");
				expect(await catalog.read(handle)).toMatchObject({
					revisionId: f.revisionId,
				});
				await withdrawFiles(f);
				const [other] =
					await f.db`select active from identity_source where workspace_id='other'`;
				expect(other.active).toBe(true);
				await expect(catalog.read(handle)).rejects.toThrow(CatalogAccessDenied);
				expect(catalog.receipts().at(-1)).toMatchObject({
					name: "workspace.read",
					outcome: "revoked",
				});
				expect(await f.identity.recheck(f.execution)).not.toBeNull();
			} finally {
				stop.abort();
			}
		});
	},
);

test("a denied release is a 403 while unexpected failures remain fatal", async () => {
	for (const error of [
		new CatalogAccessDenied(),
		new Error("Workspace access denied"),
		new Error("Stale lease"),
	]) {
		const response = await authorizedResponse(async () => {
			throw error;
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({});
	}
	await expect(
		authorizedResponse(
			async () => {
				throw Error("Input access unavailable");
			},
			async () => {},
		),
	).rejects.toThrow("Input access unavailable");
	await expect(
		authorizedResponse(async () => {
			throw Error("Unexpected failure");
		}),
	).rejects.toThrow("Unexpected failure");
});
