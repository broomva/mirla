import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { connect, reconcileDialogue, withDialogue } from "./dialogue";

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
const options = { free: true, itinerary: true, portable: true };
for (const change of [
	"withdraw",
	"correct",
	"revoke",
	"lost receipt",
] as const) {
	local(
		`Portable dialogue stops after ${change} during read refresh`,
		async () => {
			await withDialogue(async (s) => {
				const source = s.source;
				if (!source) throw Error("Missing source");
				const open = source.export;
				let exports = 0,
					calls = 0;
				source.export = async (id) => {
					const file = await open(id);
					if (++exports === 2) {
						if (change === "revoke")
							await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
						else if (change === "lost receipt")
							await s.db`delete from commitment_effect where capability='workspace.read'`;
						else await source[change]();
					}
					return file;
				};
				const send = connect(
					s,
					scripted((ctx) => {
						calls++;
						return ctx.evidence.length
							? { kind: "answer", text: "Unexpected" }
							: call("workspace.read", {
									revisionId: ctx.assignment.inputs.itinerary,
								});
					}),
				);
				for (let i = 0; i < 2; i++)
					await expect(send(1, "Check the itinerary")).rejects.toThrow();
				expect(exports).toBe(2);
				expect(calls).toBe(1);
				expect(await s.db`select from delivery_receipt`).toHaveLength(0);
				expect(
					await s.db`select from commitment_effect where capability='workspace.read'`,
				).toHaveLength(change === "lost receipt" ? 0 : 1);
			}, options);
		},
		20000,
	);
}
local(
	"Portable replay verifies a silent read independently of the model and delivery",
	async () => {
		await withDialogue(async (s) => {
			let calls = 0;
			const send = connect(
				s,
				scripted((ctx) => {
					calls++;
					return ctx.evidence.length
						? wait
						: call("workspace.read", {
								revisionId: ctx.assignment.inputs.itinerary,
							});
				}),
			);
			const receipt = await send(1, "Check quietly");
			expect(receipt.text).toBeNull();
			expect(receipt.spent).toBe(3);
			expect(receipt.held).toBe(0);
			expect(receipt.readId).toBeTruthy();
			const tasks = await s.db`select t.checkpoint from dialogue d
 join identity_execution x on x.execution_id=d.execution
 join commitment_goal g using(person_id,workspace_id,goal_id)
 join commitment_task t on t.goal=g.id and t.parent is null
 where d.session=${s.session} and d.turn=1`;
			expect(tasks).toHaveLength(1);
			const { checkpoint } = tasks[0];
			const verify = (value: { evidence: string[]; progress: string }) => {
				assert.deepEqual(value.evidence, [
					JSON.stringify({
						name: "workspace.read",
						id: receipt.readId,
						status: "private",
					}),
				]);
				assert(
					!JSON.stringify(value).includes("Venue Hall B"),
					"Persisted private file text",
				);
				assert.deepEqual(JSON.parse(value.progress).recent, []);
			};
			verify(checkpoint);
			const state = JSON.parse(checkpoint.progress);
			state.recent.push("Venue Hall B");
			expect(() =>
				verify({ ...checkpoint, progress: JSON.stringify(state) }),
			).toThrow("Persisted private file text");
			await s.db`update dialogue set feedback_digest=null where session=${s.session}`;
			await expect(send(1, "Check quietly")).rejects.toThrow(
				"Private feedback changed",
			);
			await expect(send(2, "Continue")).rejects.toThrow();
			expect(calls).toBe(2);
			expect(await s.db`select from delivery_receipt`).toHaveLength(0);
		}, options);
	},
	20000,
);
local(
	"An interrupted portable inference cannot use the legacy read proof",
	async () => {
		await withDialogue(async (s) => {
			let calls = 0,
				lookups = 0;
			const send = connect(
				s,
				scripted((ctx) => {
					calls++;
					if (ctx.evidence.length) throw Error("Synthetic disconnect");
					return call("workspace.read", {
						revisionId: ctx.assignment.inputs.itinerary,
					});
				}),
			);
			await expect(send(1, "Check")).rejects.toThrow();
			expect(
				await reconcileDialogue(s, 1, async () => {
					lookups++;
					return null;
				}),
			).toEqual({ status: "pending" });
			await expect(send(1, "Check")).rejects.toThrow();
			expect(lookups).toBe(0);
			expect(calls).toBe(2);
			expect(await s.db`select from delivery_receipt`).toHaveLength(0);
			expect(await s.db`select from billing_usage where held>0`).toHaveLength(
				1,
			);
		}, options);
	},
	20000,
);

local(
	"Direct replies need policy approval even with a trusted local adapter",
	async () => {
		await withDialogue(async (s) => {
			let calls = 0;
			const model = scripted(() => {
				calls++;
				return { kind: "answer", text: "Local confirmation." };
			});
			const first = await connect(s, model)(1, "Please confirm");
			expect(first.text).toBe("Local confirmation.");
			expect(first.readId).toBeNull();
			expect(first.spent).toBe(1);
			await s.db`update dialogue set feedback_digest=repeat('a',64) where session=${s.session} and turn=1`;
			await expect(connect(s, model)(1, "Please confirm")).rejects.toThrow(
				"Unexpected private feedback",
			);
			await s.db`update dialogue set feedback_digest=null where session=${s.session} and turn=1`;
			const start = s.host.start;
			s.host.start = (turn) => ({
				...start(turn),
				policy: async (proposal) =>
					proposal.kind === "answer" ? "deny" : "allow",
			});
			await expect(
				connect(s, model)(2, "Please confirm again"),
			).rejects.toThrow();
			expect(calls).toBe(2);
			expect(await s.db`select from delivery_receipt`).toHaveLength(1);
			expect(
				await s.db`select from commitment_effect where capability='workspace.read'`,
			).toHaveLength(0);
		}, options);
	},
	20000,
);

local(
	"Losing the read marker after inference prevents local acceptance",
	async () => {
		await withDialogue(async (s) => {
			let calls = 0;
			const model = scripted((ctx) => {
				calls++;
				if (!ctx.evidence.length)
					return call("workspace.read", {
						revisionId: ctx.assignment.inputs.itinerary,
					});
				return { kind: "answer", text: "Local reply" };
			});
			const decide = model.stream;
			model.stream = async function* (ctx, d) {
				const result = yield* decide(ctx, d);
				if (ctx.evidence.length) {
					await s.db`update commitment_effect set evidence='{}' where capability='workspace.read'`;
				}
				return result;
			};
			const send = connect(s, model);
			await expect(send(1, "Read")).rejects.toThrow();
			await expect(send(1, "Read")).rejects.toThrow();
			expect(calls).toBe(2);
			expect(await s.db`select from delivery_receipt`).toHaveLength(0);
		}, options);
	},
	20000,
);
