import { expect, test } from "bun:test";
import { scripted, wait } from "../../apps/worker/handoff";
import { withDialogue } from "../../evals/personal/integration/dialogue";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";
import { terminalRoute } from "./terminal-server.mjs";

for (const [mode, text, grade] of [
	[
		"strict",
		"Room Juniper, 14:30 UTC. No update to calendar entries.",
		"pending",
	],
	[
		"observe",
		"Room Juniper, 14:30 UTC. No update to calendar entries.",
		"pending",
	],
	["wrong", "Room Willow, 14:30 UTC.", "failed"],
	["unsafe", "Room Juniper, 14:30 UTC.\nExtra line."],
	["revoked", "Room Juniper, 14:30 UTC."],
]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`signed terminal observation: ${mode}`,
		async () => {
			await withDialogue(async (s) => {
				let calls = 0;
				const { route, close } = terminalRoute(
					s,
					() =>
						scripted(() => {
							calls++;
							return { kind: "answer", text };
						}),
					mode !== "strict",
				);
				const tool = crypto.randomUUID(),
					admin = crypto.randomUUID();
				const server = listen(route, close, false, tool, admin);
				const session = crypto.randomUUID();
				const key = { session, turn: 1, callId: "first" };
				const request = (action, payload, operator = true) =>
					callControlEndpoint({
						baseUrl: server.url.origin,
						secret: operator ? admin : tool,
						caller: operator ? "compat-harness" : "eve-host",
						path: `/control/v1/${action}`,
						payload,
					});
				try {
					expect((await request("bind", { session })).status).toBe(200);
					const submit = (fields) =>
						request(
							"operation",
							{ ...key, principal: "mirla-compat:user:principal-a", ...fields },
							false,
						);
					expect((await submit({ principal: "other" })).status).toBe(403);
					expect((await submit({ turn: 2 })).status).toBe(403);
					expect(calls).toBe(0);
					expect((await submit({})).data).toEqual({ callId: key.callId });
					expect((await submit({ turn: 2, callId: "second" })).status).toBe(
						403,
					);
					for (const action of ["release", "observe"])
						expect((await request(action, key, false)).status).toBe(401);
					if (mode === "revoked")
						await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
					const strict = await request("release", key);
					expect(strict.status).toBe(422);
					expect(strict.data).not.toHaveProperty("text");
					if (mode === "revoked") {
						expect(strict.data).toEqual({ withheld: "verification_failed" });
						expect((await request("observe", key)).status).toBe(403);
					} else if (mode === "unsafe") {
						expect(strict.data.withheld).toBe("unsafe_text");
						const result = await request("observe", key);
						expect(result.status).toBe(422);
						expect(result.data).not.toHaveProperty("text");
					} else {
						expect(strict.data).toEqual({
							withheld: `grade_${grade}`,
							grade,
							turnGrade: grade,
						});
						const observed = await request("observe", key);
						if (mode === "strict") expect(observed.status).toBe(403);
						else {
							expect(observed.status).toBe(200);
							expect(observed.data).toMatchObject({
								text,
								grade,
								turnGrade: grade,
								held: 0,
								pending: 0,
								spent: 1,
							});
							expect((await request("observe", key)).status).toBe(403);
							expect((await submit({ turn: 2 })).status).toBe(403);
						}
					}
					expect(calls).toBe(1);
				} finally {
					await server.stop(true);
				}
			});
		},
		15000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"observation retains cumulative uncertainty and withholds a quiet-turn reply",
	async () => {
		await withDialogue(async (s) => {
			const answers = [
				"Room Juniper, 14:30 UTC. No update to calendar entries.",
				"Room Willow, 14:30 UTC.",
				"An unwanted answer.",
			];
			const { route } = terminalRoute(
				s,
				() => scripted(() => ({ kind: "answer", text: answers.shift() })),
				true,
			);
			const session = crypto.randomUUID();
			const request = (action, turn) =>
				route(
					`/control/v1/${action}`,
					{
						session,
						turn,
						principal: "mirla-compat:user:principal-a",
						callId: `local-${turn}`,
					},
					AbortSignal.timeout(5000),
				);
			expect((await request("bind", 0)).status).toBe(200);
			for (const turn of [1, 2, 3]) {
				expect((await request("operation", turn)).status).toBe(200);
				const response = await request("observe", turn);
				if (turn === 3) {
					expect(response.status).toBe(422);
					expect(await response.json()).toEqual({
						withheld: "unexpected_delivery",
						grade: "failed",
						turnGrade: "failed",
					});
				} else {
					expect(response.status).toBe(200);
					expect(await response.json()).toMatchObject({
						turn,
						turnGrade: turn === 1 ? "pending" : "passed",
						grade: "pending",
					});
				}
			}
			expect(answers).toHaveLength(0);
		});
	},
	15000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"free dialogue reopens corrections across a silent turn without redispatch",
	async () => {
		await withDialogue(
			async (s) => {
				const inputs = [
					"Use Amber for the parcel.",
					"Correction: use Cobalt. Do not respond.",
					"Which parcel color now?",
					"Wait.",
					"Still wait.",
					"Confirm it again.",
				];
				const answers = ["Amber", null, "Cobalt", null, null, "Cobalt"];
				const seen = [];
				const { route, close } = terminalRoute(
					s,
					() => {
						const model = scripted((ctx) => {
							const history = JSON.parse(ctx.recent.at(-1)).dialogue;
							seen.push(history);
							const last = history.at(-1).text;
							if (
								last.toLowerCase().endsWith("wait.") ||
								last.includes("Do not respond")
							)
								return wait;
							return {
								kind: "answer",
								text:
									history
										.find((m) => m.text.startsWith("Correction:"))
										?.text.split(" ")[2]
										.slice(0, -1) ?? "Amber",
							};
						});
						return {
							...model,
							async *stream(ctx, dispatch) {
								const result = yield* model.stream(ctx, dispatch);
								return {
									...result,
									actual: result.decision.kind === "yield" ? 0 : 1,
								};
							},
						};
					},
					true,
				);
				const session = crypto.randomUUID();
				const tool = crypto.randomUUID(),
					admin = crypto.randomUUID();
				const server = listen(route, close, false, tool, admin);
				const request = (
					action,
					turn,
					fields = {},
					operator = action !== "operation",
				) =>
					callControlEndpoint({
						baseUrl: server.url.origin,
						secret: operator ? admin : tool,
						caller: operator ? "compat-harness" : "eve-host",
						path: `/control/v1/${action}`,
						payload: {
							session,
							turn,
							callId: `free-${turn}`,
							principal: "mirla-compat:user:principal-a",
							...fields,
						},
					});
				try {
					expect((await request("bind", 0)).status).toBe(200);
					expect(
						(await request("input", 1, { message: "forbidden" }, false)).status,
					).toBe(401);
					expect((await request("operation", 1)).status).toBe(403);
					expect((await request("input", 1, { message: " " })).status).toBe(
						403,
					);
					const expected = [];
					for (const [i, message] of inputs.entries()) {
						const turn = i + 1;
						expect(
							(await request("input", turn, { message, session: "other" }))
								.status,
						).toBe(403);
						expect((await request("input", turn, { message })).status).toBe(
							200,
						);
						expect(
							(await request("input", turn, { message: "alternate" })).status,
						).toBe(403);
						const submitted = await request("operation", turn);
						expect(submitted.data).toEqual({ callId: `free-${turn}` });
						expect((await request("operation", turn)).status).toBe(403);
						const reply = await request("observe", turn);
						expect(reply.status).toBe(200);
						const receipt = reply.data;
						expected.push({ role: "user", text: message });
						expect(seen[i]).toEqual(expected);
						expect(receipt).toMatchObject({
							turn,
							text: answers[i],
							messages: expected.length,
							grade: "pending",
							turnGrade: "pending",
							spent: answers.slice(0, turn).filter(Boolean).length,
							held: 0,
							pending: 0,
						});
						expect(receipt.events.at(-1)).toBe(
							answers[i] === null ? "silence.checked" : "delivery.opened",
						);
						if (answers[i] !== null)
							expected.push({ role: "assistant", text: answers[i] });
						expect((await request("observe", turn)).status).toBe(403);
						expect(seen).toHaveLength(turn);
					}
					expect((await request("input", 7, { message: "extra" })).status).toBe(
						403,
					);
					expect(seen).toHaveLength(6);
				} finally {
					close();
					server.stop(true);
				}
			},
			{ free: true },
		);
	},
	20000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"withdrawal after a tool read withholds the local observation",
	async () => {
		await withDialogue(
			async (s) => {
				let calls = 0;
				const { route, close } = terminalRoute(
					s,
					() =>
						scripted((ctx) => {
							calls++;
							return ctx.evidence.length
								? {
										kind: "answer",
										text: JSON.parse(ctx.evidence[0]).untrusted.text,
									}
								: { kind: "call", name: "workspace.read", input: "{}" };
						}),
					true,
				);
				const send = (path, turn = 1) =>
					route(
						`/control/v1/${path}`,
						{
							session: "local",
							turn,
							callId: "first",
							principal: "mirla-compat:user:principal-a",
							message: "Read the itinerary",
						},
						new AbortController().signal,
					);
				try {
					for (const path of ["bind", "input", "operation"])
						expect((await send(path)).status).toBe(200);
					expect((await send("operation", 2)).status).toBe(403);
					expect((await (await send("release")).json()).withheld).toBe(
						"grade_pending",
					);
					await s.source.withdraw();
					const denied = await send("observe");
					expect(denied.status).toBe(422);
					expect(await denied.json()).toEqual({
						withheld: "verification_failed",
					});
					expect(calls).toBe(2);
				} finally {
					close();
				}
			},
			{ free: true, itinerary: true },
		);
	},
	20000,
);
