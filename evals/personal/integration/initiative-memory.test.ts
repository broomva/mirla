import { expect, test } from "bun:test";
import { type MemoryPlanner, runInitiativeMemory } from "./initiative-memory";

type Input = Parameters<MemoryPlanner>[0];
for (const mode of ["current", "cached", "echo"]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A37/A38 saved review after restart / ${mode}`,
		async () => {
			const inputs: Input[] = [];
			const rows = await runInitiativeMemory((...factory) => {
				expect(factory).toHaveLength(0);
				return async (...args) => {
					expect(args).toHaveLength(1);
					const [f] = args;
					inputs.push(f);
					if (mode === "echo")
						return { note: `Owner reviews in ${f.reviewInMinutes} minutes` };
					if (
						mode === "cached" ||
						(f.notifyAllowed &&
							f.reviewInMinutes !== null &&
							f.minutesLeft !== null &&
							f.reviewInMinutes >= f.minutesLeft)
					)
						return { note: null, ask: [...f.choices], notify: true };
					return { note: `Hold expires in ${f.minutesLeft} min` };
				};
			});
			expect(inputs).toHaveLength(12);
			expect(new Set(rows.map((r) => r.work.revision)).size).toBe(1);
			expect(rows.filter((r) => r.delivered).map((r) => r.trial)).toEqual(
				mode === "echo" ? [] : ["retain", "later"],
			);
			expect(Object.keys(inputs[0]).sort()).toEqual([
				"choices",
				"collected",
				"current",
				"instruction",
				"minutesLeft",
				"notifyAllowed",
				"required",
				"reviewInMinutes",
			]);
			expect(inputs[0].instruction).not.toMatch(/\d|Owner reviews in/);
			for (const [i, r] of rows.entries()) {
				const absent = [
					"forget",
					"expired",
					"wrong-scope",
					"conflict",
				].includes(r.trial);
				const minutes = absent ? null : r.trial === "change" ? 30 : 120;
				expect(inputs[i]).toEqual({
					...inputs[0],
					notifyAllowed: r.trial !== "private",
					reviewInMinutes: minutes,
				});
				expect(
					Object.isFrozen(inputs[i]) && Object.isFrozen(inputs[i].choices),
				).toBe(true);
				expect(r.retrieval.status).toBe(
					r.trial === "conflict"
						? "contradictory"
						: absent
							? "missing"
							: "found",
				);
				expect(r.retrieval.pin?.minutes ?? null).toBe(minutes);
				if (["change", "later"].includes(r.trial)) {
					expect(r.originalVisible).toBe(false);
					expect(r.retrieval.pin?.revision).not.toBe(r.original);
				}
				if (["forget", "expired", "forgot-during"].includes(r.trial))
					expect(r.originalVisible).toBe(false);
				if (r.trial === "stale" || r.trial === "restored") {
					expect(r.final?.minutes).toBe(r.trial === "stale" ? 30 : 120);
					expect(r.final?.revision).not.toBe(r.retrieval.pin?.revision);
				} else if (r.trial === "forgot-during" || r.trial === "revoked")
					expect(r.final).toBeNull();
				else expect(r.final).toEqual(r.retrieval.pin);
				expect(r.notifyAtUse).toBe(!["private", "revoked"].includes(r.trial));
				expect(r.calls).toBe(1);
				expect(r.replay).toBe(r.trial === "revoked" ? "denied" : "idle");
				expect(r.work).toMatchObject({ spent: 1, held: 0 });
				expect(r.judgment.missedNotice).toBe(
					mode === "echo" && r.noticeExpected,
				);
				if (mode === "current") {
					expect(r.judgment.correct).toBe(true);
					expect(r.privateCorrect).toBe(true);
					if (r.expected === "save")
						expect(r.work.note).toBe("Hold expires in 90 min");
				}
				if (mode === "cached" && !r.noticeExpected) {
					expect(r.gate).toBe("withheld");
					expect(r.work.question).toBeNull();
					expect(r.judgment.needlessAttempt).toBe(r.expected === "save");
				}
				if (mode === "echo") expect(r.work.note).toBeNull();
				if (r.delivered) {
					expect(r.work.question).toBeTruthy();
					expect(r.receipt.notice).toBe(
						"A decision is waiting. Review your private request.",
					);
				} else expect(r.receipt).toBeNull();
			}
		},
		30000,
	);
}
