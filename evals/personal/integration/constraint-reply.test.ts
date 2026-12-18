import { expect, test } from "bun:test";
import { runConstraintReply } from "./constraint-recovery";

for (const mode of [
	"match",
	"unavailable",
	"withdraw-before",
	"withdraw-after",
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A7 A15 corrected local reply: ${mode}`,
		async () => {
			const result = await runConstraintReply("West", mode);
			expect(result).toMatchObject({
				artifact: "West | Synthetic citation",
				attempts: 1,
				accepted: mode === "withdraw-before" ? 0 : 1,
				status:
					mode === "unavailable"
						? "pending"
						: mode === "withdraw-before"
							? "denied"
							: "accepted",
				spent: 7,
				held: mode === "unavailable" ? 1 : 0,
			});
		},
		30000,
	);

for (const mode of [
	"late-match",
	"late-missing",
	"late-wrong-version",
	"late-wrong-operation",
	"late-withdrawn",
	"late-repaired",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A7 A15 explicit receipt recovery: ${mode}`,
		async () => {
			const report = await runConstraintReply("East", mode);
			const recovered =
				mode === "late-match" ||
				mode === "late-withdrawn" ||
				mode === "late-repaired";
			const pending = {
				operation: report.operation,
				spent: 7,
				held: 1,
				settlements: 0,
			};
			const settled = {
				operation: report.operation,
				spent: 7,
				held: 0,
				settlements: 1,
			};
			expect(report).toMatchObject({
				initial: { spent: 7, held: 1 },
				artifact: "East | Synthetic citation",
				attempts: 1,
				accepted: 1,
				spent: 7,
				held: recovered ? 0 : 1,
				status: recovered ? "accepted" : "pending",
			});
			expect(report.history).toEqual(
				mode === "late-repaired"
					? [pending, settled]
					: [recovered ? settled : pending],
			);
		},
		30000,
	);
}
