import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { connect, withDialogue } from "./dialogue";

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
local(
	"Authorized itinerary correction and silent replay",
	async () => {
		await withDialogue(
			async (s) => {
				const source = s.source;
				if (!source) throw Error("Missing fixture");
				let calls = 0;
				const send = connect(
					s,
					scripted((ctx) => {
						calls++;
						expect(ctx.capabilities).toEqual(["workspace.read"]);
						if (ctx.assignment.outcome === "Quiet") return wait;
						if (!ctx.evidence.length) return call("workspace.read", {});
						return {
							kind: "answer",
							text: JSON.parse(ctx.evidence[0]).untrusted.text,
						};
					}),
				);
				const first = await send(1, "Check the itinerary");
				expect(first.text).toBe("Venue Hall B, 09:00 UTC.");
				expect(first.readId).toBeTruthy();
				expect(first.spent).toBe(2);
				await source.correct();
				const second = await send(2, "Check again");
				expect(second.text).toBe("Venue Hall D, 11:30 UTC.");
				expect(second.readId).not.toBe(first.readId);
				expect(second.grade).toBe("pending");
				expect((await send(3, "Quiet")).readId).toBeNull();
				const replay = await send(1, "Check the itinerary");
				expect(replay.readId).toBe(first.readId);
				expect(replay.text).toBe(first.text);
				expect(replay.spent).toBe(5);
				expect(calls).toBe(5);
				await source.withdraw();
				for (const [n, q] of [
					[2, "Check again"],
					[4, "Check again"],
				] as const)
					await expect(send(n, q)).rejects.toThrow();
				expect(calls).toBe(5);
				const reads =
					await s.db`select operation_id from commitment_effect where capability='workspace.read'`;
				expect(
					reads.map((r: { operation_id: string }) => r.operation_id).sort(),
				).toEqual([first.readId, second.readId].sort());
			},
			{ free: true, itinerary: true },
		);
	},
	20000,
);

local(
	"A lost read receipt blocks release, including earlier replay",
	async () => {
		await withDialogue(
			async (s) => {
				const send = connect(
					s,
					scripted((ctx) =>
						ctx.assignment.outcome === "Hello"
							? { kind: "answer", text: "Hello." }
							: ctx.evidence.length
								? wait
								: call("workspace.read", {}),
					),
				);
				expect((await send(1, "Hello")).readId).toBeNull();
				const read = await send(2, "Check silently");
				expect(read.text).toBeNull();
				expect(read.readId).toBeTruthy();
				await s.db`update commitment_effect set evidence='{}' where operation_id=${read.readId ?? null}`;
				await expect(send(2, "Check silently")).rejects.toThrow();
				await expect(send(1, "Hello")).rejects.toThrow();
			},
			{ free: true, itinerary: true },
		);
	},
	20000,
);

for (const input of [{ revisionId: "other" }, {}]) {
	local(
		"Bounded workspace read rejects " +
			(Object.keys(input).length
				? "caller-selected revisions"
				: "a second call"),
		async () => {
			await withDialogue(
				async (s) => {
					let models = 0;
					const send = connect(
						s,
						scripted(() => {
							models++;
							return call("workspace.read", input);
						}),
					);
					await expect(send(1, "Look up the itinerary")).rejects.toThrow();
					const count = Object.keys(input).length ? 0 : 1;
					expect(models).toBe(1 + count);
					expect(
						(
							await s.db`select from commitment_effect where capability='workspace.read'`
						).length,
					).toBe(count);
					expect((await s.db`select from delivery_receipt`).length).toBe(0);
				},
				{ free: true, itinerary: true },
			);
		},
		20000,
	);
}
