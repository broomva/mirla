import { expect, test } from "bun:test";
import { Billing } from "../../packages/billing";
import type { Context, Decision, Runtime } from "../../packages/runtime";
import { digest } from "../../packages/sandbox";
import { withFixture } from "./fixture";
import { type AgentHost, createAgent } from "./index";
import { localComputer, synthetic } from "./synthetic";

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A1/A4/A11 portable tools recover from invalid input and correct one commitment",
	async () => {
		await synthetic();
	},
	30000,
);
test.skipIf(!process.env.MIRLA_TEST_SOCKET || !localComputer())(
	"A2/A8 portable computer uses a published revision and returns private output",
	async () => {
		await synthetic(localComputer());
	},
	60000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A5 failed retrieval and erasure withhold stale evidence and preserve a live control",
	async () => {
		await withFixture(async (f) => {
			const seen: Context[] = [];
			let erased = false;
			const agent = createAgent(
				{
					db: f.db,
					clock: () => new Date(),
					key: () => new Uint8Array(32),
					leaseMs: 60000,
					start: () => ({
						identity: f.identity,
						profile: "synthetic",
						policy: async () => "allow",
						lookup: async () => null,
						model: {
							profile: "synthetic",
							levels: new Map([["default", 1]]),
							async *stream(context, d) {
								await d.guard();
								seen.push(context);
								yield "";
								const decision: Decision =
									seen.length <= 3
										? {
												kind: "call",
												name: "memory.search",
												input: JSON.stringify({ text: "itinerary" }),
											}
										: { kind: "yield", question: "Check evidence" };
								return { decision, actual: 1 };
							},
						},
					}),
				},
				f.execution,
				{
					...f,
					memory: {
						async payload(execution, query) {
							const response = await f.memory.payload(execution, query);
							// Simulate a faulty service returning the same stale row on both reads.
							if (response.status === "found" && seen.length <= 2)
								return {
									...response,
									status:
										seen.length === 1
											? ("failed" as const)
											: ("unavailable" as const),
								};
							if (!erased && response.status === "found")
								erased = await f.memory.forget(f.execution, f.memoryRevision);
							return response;
						},
					},
				},
			);
			expect(
				(await agent.dispatch(new AbortController().signal, "request")).status,
			).toBe("waiting");
			expect(erased).toBe(true);
			expect(seen).toHaveLength(4);
			expect(JSON.parse(seen[1].recent.at(-1) ?? "{}").untrusted).toEqual({
				status: "failed",
			});
			expect(JSON.parse(seen[2].recent.at(-1) ?? "{}").untrusted).toEqual({
				status: "unavailable",
			});
			expect(JSON.parse(seen[3].recent.at(-1) ?? "{}")).toMatchObject({
				name: "memory.search",
				status: "unavailable",
			});
			expect(JSON.stringify(seen)).not.toContain("Hall B");
			expect(
				(await f.memory.payload(f.execution, { text: "itinerary" })).status,
			).toBe("missing");
			expect(
				(await f.memory.payload(f.execution, { text: "digest" })).status,
			).toBe("found");
		});
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A1/A8 bind the requested revision and fit escaped text in the private result",
	async () => {
		await withFixture(async (f) => {
			const seen: Context[] = [];
			const original = await f.workspace.export(f.execution, f.revisionId);
			const content = Buffer.from("\n".repeat(32768));
			const cases = [
				{ ...original, revisionId: crypto.randomUUID() },
				{ ...original, size: original.size + 1 },
				{ ...original, digest: "0".repeat(64) },
				original,
				{ ...original, content, digest: digest(content), size: content.length },
			];
			const agent = createAgent(
				{
					db: f.db,
					clock: () => new Date(),
					key: () => new Uint8Array(32),
					leaseMs: 60000,
					start: () => ({
						identity: f.identity,
						profile: "synthetic",
						policy: async () => "allow",
						lookup: async () => null,
						model: {
							profile: "synthetic",
							levels: new Map([["default", 1]]),
							async *stream(context, d) {
								await d.guard();
								seen.push(context);
								yield "";
								const decision: Decision =
									seen.length <= cases.length
										? {
												kind: "call",
												name: "workspace.read",
												input: JSON.stringify({ revisionId: f.revisionId }),
											}
										: { kind: "yield", question: "Review" };
								return { decision, actual: 1 };
							},
						},
					}),
				},
				f.execution,
				{
					...f,
					workspace: {
						...f.workspace,
						async export() {
							return cases[seen.length - 1];
						},
					},
				},
			);
			expect(
				(await agent.dispatch(new AbortController().signal, "request")).status,
			).toBe("waiting");
			expect(seen).toHaveLength(cases.length + 1);
			const statuses = seen
				.slice(1)
				.map((c) => JSON.parse(c.evidence.at(-1) ?? "{}").status);
			expect(statuses).toEqual([
				"unavailable",
				"unavailable",
				"unavailable",
				"private",
				"private",
			]);
			expect(JSON.stringify(seen.slice(0, 4))).not.toContain("Hall B");
			expect(JSON.parse(seen[4].recent.at(-1) ?? "{}").untrusted.text).toBe(
				original.content.toString(),
			);
			const feedback = seen[5].recent.at(-1) ?? "{}";
			const preview = JSON.parse(feedback).untrusted;
			expect(preview.truncated).toBe(true);
			expect(preview.digest).toBe(digest(content));
			expect(preview.text.length).toBeGreaterThan(0);
			expect(preview.text).toBe(
				content.toString().slice(0, preview.text.length),
			);
			expect(Buffer.byteLength(feedback)).toBeLessThanOrEqual(65536);
		});
	},
	30000,
);

for (const reason of ["policy withdrawal", "deadline", "post-guard expiry"]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A32 ${reason} prevents further model contact and releases the reservation`,
		async () => {
			await withFixture(async (f) => {
				let reads = 0;
				let toolChecks = 0;
				let afterApproval = 0;
				let calls = 0;
				const agent = createAgent(
					{
						db: f.db,
						clock: () =>
							new Date(
								Date.now() +
									((reason === "deadline" && reads >= 2) ||
									// After the tool's guard policy check, allow its scope recheck,
									// then advance the host clock at the synchronous commit window.
									(reason === "post-guard expiry" &&
										toolChecks === 3 &&
										++afterApproval >= 2)
										? 600000
										: 0),
							),
						key: () => new Uint8Array(32),
						leaseMs: 60000,
						start: () => ({
							identity: f.identity,
							profile: "synthetic",
							lookup: async () => null,
							policy: async (proposal) => {
								if (proposal.kind === "call") toolChecks++;
								return reason === "policy withdrawal" &&
									proposal.kind === "model" &&
									reads >= 2
									? "deny"
									: "allow";
							},
							model: {
								profile: "synthetic",
								levels: new Map([["default", 1]]),
								async *stream(_context, d) {
									calls++;
									await d.guard();
									yield "";
									return {
										actual: 1,
										decision: {
											kind: "call",
											name: "workspace.read",
											input: JSON.stringify({ revisionId: f.revisionId }),
										},
									};
								},
							},
						}),
					},
					f.execution,
					{
						...f,
						workspace: {
							...f.workspace,
							async export(e, id) {
								const file = await f.workspace.export(e, id);
								reads++;
								return file;
							},
						},
					},
				);
				const result = await agent.dispatch(
					new AbortController().signal,
					"request",
				);
				expect(reads).toBe(reason === "post-guard expiry" ? 0 : 2);
				expect(result.status).toBe(
					reason === "policy withdrawal" ? "denied" : "reassess",
				);
				expect(calls).toBe(1);
				const { receipts } = await new Billing(f.db).inspect(f.execution);
				expect(receipts.reduce((sum, r) => sum + r.held, 0)).toBe(0);
				expect(receipts.reduce((sum, r) => sum + (r.spent ?? 0), 0)).toBe(2);
			});
		},
		30000,
	);
}

for (const optIn of [false, true]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`Portable file host requires explicit reply opt-in (${optIn})`,
		async () => {
			await withFixture(
				async (f) => {
					let accepted = 0;
					let policies = 0;
					const contexts: Context[] = [];
					const delivery: Runtime["delivery"] = {
						maximum: 1,
						async run(_input, d) {
							await d.guard();
							accepted++;
							return { actual: 0, evidence: "accepted" };
						},
					};
					const host: AgentHost = {
						db: f.db,
						clock: () => new Date(),
						key: () => new Uint8Array(32),
						leaseMs: 60000,
						start: () => ({
							identity: f.identity,
							profile: "synthetic",
							policy: async (proposal) => {
								if (proposal.kind === "answer") policies++;
								return "allow";
							},
							lookup: async () => null,
							delivery,
							...(optIn ? { reply: delivery } : {}),
							model: {
								profile: "synthetic",
								levels: new Map([["default", 1]]),
								async *stream(ctx, d) {
									await d.guard();
									contexts.push(ctx);
									yield "";
									const decision: Decision =
										contexts.length === 1
											? { kind: "answer", text: "Local reply" }
											: { kind: "yield", question: "Await evidence" };
									return { actual: 1, decision };
								},
							},
						}),
					};
					const file = { export: f.workspace.export };
					for (const bad of [
						{ ...f, file },
						{ file, computer: {} },
						{ file: undefined },
					])
						expect(() =>
							createAgent(
								host,
								f.execution,
								bad as unknown as { file: typeof file },
							),
						).toThrow("Expected an isolated file reader");
					const agent = createAgent(host, f.execution, { file });
					const result = await agent.dispatch(
						new AbortController().signal,
						"request",
					);
					expect(result.status).toBe(optIn ? "complete" : "waiting");
					expect(contexts[0].capabilities).toContain("workspace.read");
					expect(contexts[0].capabilities).not.toContain("memory.search");
					expect(accepted).toBe(optIn ? 1 : 0);
					expect(policies > 0).toBe(optIn);
					if (!optIn) expect(contexts[1].recent).toContain("Denied: notify");
				},
				{ notify: true },
			);
		},
		20000,
	);
}
