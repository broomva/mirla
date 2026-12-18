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
