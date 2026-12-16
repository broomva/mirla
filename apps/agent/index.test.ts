import { expect, test } from "bun:test";
import type { Context, Decision } from "../../packages/runtime";
import { withFixture } from "./fixture";
import { createAgent } from "./index";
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
	"A5 erasure before inference withholds recalled evidence and preserves a live control",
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
									seen.length === 1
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
			expect(seen).toHaveLength(2);
			expect(JSON.parse(seen[1].recent.at(-1) ?? "{}")).toMatchObject({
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
