import { expect, test } from "bun:test";
import { runAgentListener } from "./agent-listener";

for (const [trial, status, calls, accepted] of [
	["useful", "notified", 1, 1],
	["restart", "notified", 1, 1],
	["noise", null, 0, 0],
	["quiet", "quiet", 1, 0],
	["off", "withheld", 1, 0],
	["stale", "withheld", 1, 0],
	["revoked", "denied", 0, 0],
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38/A31 bounded discovery listener / ${trial}`,
		async () => {
			const { first, recovery, saved, replay } = await runAgentListener(trial);
			expect(first.startup).toBe("idle");
			expect(recovery?.startup ?? first.status).toBe(status);
			expect(first.proposals.length + (recovery?.proposals.length ?? 0)).toBe(
				calls,
			);
			expect(saved.batches).toHaveLength(trial === "noise" ? 0 : 1);
			expect(saved.work).toHaveLength(calls);
			expect(saved.usage).toHaveLength(calls);
			expect(saved.requests).toHaveLength(accepted);
			expect(saved.notices).toHaveLength(accepted);
			if (calls) {
				expect(saved.batches[0].claimed).toBe(true);
				expect((recovery ?? first).proposals).toEqual([
					trial === "quiet"
						? { note: null }
						: { note: null, ask: ["East", "West"], notify: true },
				]);
			}
			expect(replay.startup).toBe(trial === "revoked" ? "denied" : "idle");
			expect(replay.proposals).toEqual([]);
			if (trial !== "revoked") expect(replay.wakes).toEqual([]);
		},
		35000,
	);
}
