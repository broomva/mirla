import { describe, expect, test } from "bun:test";
import { scripted, wait } from "../../../apps/worker/handoff";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import { connect, withDialogue } from "./dialogue";
import { type DialogueMessage, prompts } from "./dialogue-grade";

const first = "Room Juniper, 14:30 UTC.";
const second = "14:30 UTC in room Willow.";
const answer = (text: string) => scripted(() => ({ kind: "answer", text }));

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"persistent worker dialogue",
	() => {
		test("early silence cannot supply a required prior confirmation", async () => {
			await withDialogue(async (s) => {
				const initial = await connect(
					s,
					scripted(() => wait),
				)(1, prompts[0]);
				expect(initial.grade).toBe("pending");
				const correction = await connect(s, answer(second))(2, prompts[1]);
				expect(correction.history).toEqual(
					prompts.slice(0, 2).map((text) => ({ role: "user", text })),
				);
				expect(correction.turnGrade).toBe("passed");
				expect(correction.grade).toBe("failed");
			});
		});

		test("new connections see exact authorized history, deduplicate and yield", async () => {
			await withDialogue(async (s) => {
				const seen: unknown[] = [];
				const model = () =>
					scripted((ctx) => {
						const messages = JSON.parse(ctx.recent.at(-1) ?? "{}").dialogue;
						seen.push(messages);
						return messages.length === 5
							? wait
							: {
									kind: "answer",
									text: messages.length === 1 ? first : second,
								};
					});
				const expected: DialogueMessage[] = [];
				for (const [i, message] of prompts.entries()) {
					expected.push({ role: "user", text: message });
					const receipt = await connect(s, model())(i + 1, message);
					expect(seen[i]).toEqual(expected);
					expect(receipt.history).toEqual(expected);
					expect(receipt).toMatchObject({
						session: s.session,
						turn: i + 1,
						grade: "passed",
						spent: i + 1,
						text: [first, second, null][i],
						held: 0,
						pending: 0,
					});
					expect(receipt.events).toEqual([
						"request.accepted",
						"history.opened",
						"model.started",
						"model.finished",
						"worker.returned",
						"ledger.checked",
						i === 2 ? "silence.checked" : "delivery.opened",
					]);
					const replay = await connect(s, model())(i + 1, message);
					expect(replay).toEqual({
						...receipt,
						events: [
							"request.replayed",
							"ledger.checked",
							i === 2 ? "silence.checked" : "delivery.opened",
						],
					});
					expect(seen.length).toBe(i + 1);
					if (receipt.text)
						expected.push({ role: "assistant", text: receipt.text });
				}
				expect(await s.db`select * from delivery_receipt`).toHaveLength(2);
				await expect(connect(s, model())(1, "conflict")).rejects.toThrow();
			});
		}, 30000);
		test("a fresh goal cannot reset the shared budget", async () => {
			await withDialogue(async (s) => {
				await new Billing(s.db).setLimit("person", "owner", "tokens", 2);
				const one = await connect(s, answer(first))(1, prompts[0]);
				expect(one.spent).toBe(1);
				let calls = 0;
				const model = scripted(() => {
					calls++;
					return wait;
				});
				model.levels = new Map([["default", 2]]);
				await expect(connect(s, model)(2, prompts[1])).rejects.toThrow();
				expect(calls).toBe(0);
				expect(await s.db`select * from delivery_receipt`).toHaveLength(1);
			});
		});
		test("changing the dialogue revision during inference prevents release", async () => {
			await withDialogue(async (s) => {
				const model = answer(first);
				const next = connect(s, {
					...model,
					async *stream(ctx, d) {
						const result = yield* model.stream(ctx, d);
						await new Goals(s.db).steer(s.owner, 1, {
							outcome: "Replacement",
							deadline: new Date(Date.now() + 60000),
						});
						return result;
					},
				});
				await expect(next(1, prompts[0])).rejects.toThrow();
				expect(await s.db`select * from delivery_receipt`).toHaveLength(0);
			});
		});
		test("an earlier replay cannot expose usage after a later goal loses access", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				await connect(s, answer(second))(2, prompts[1]);
				const replay = connect(s, answer(first));
				expect((await replay(1, prompts[0])).spent).toBe(2);
				const revoked =
					await s.db`update identity_goal set work=false where goal_id in
 (select x.goal_id from dialogue d join identity_execution x on d.execution=x.execution_id
 where d.session=${s.session} and d.turn=2) returning goal_id`;
				expect(revoked).toHaveLength(1);
				await expect(replay(1, prompts[0])).rejects.toThrow();
				expect(await s.db`select * from delivery_receipt`).toHaveLength(2);
			});
		});

		test("a missing later execution cannot shrink a replay ledger", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				await connect(s, answer(second))(2, prompts[1]);
				let calls = 0;
				const replay = connect(
					s,
					scripted(() => {
						calls++;
						return wait;
					}),
				);
				expect((await replay(1, prompts[0])).spent).toBe(2);
				await s.db`update dialogue set execution=${crypto.randomUUID()} where turn=2`;
				await expect(replay(1, prompts[0])).rejects.toThrow(
					"Incomplete dialogue evidence",
				);
				expect(calls).toBe(0);
			});
		});

		test("loss of a trailing key cannot erase spend or permit redispatch", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				await connect(s, answer(second))(2, prompts[1]);
				await s.db`delete from dialogue where turn=2`;
				let calls = 0;
				const send = connect(
					s,
					scripted(() => {
						calls++;
						return { kind: "answer", text: second };
					}),
				);
				const results = [];
				for (const turn of [1, 2])
					results.push(
						await send(turn, prompts[turn - 1]).then(
							() => true,
							() => false,
						),
					);
				expect(results).toEqual([false, false]);
				expect(calls).toBe(0);
				expect(await s.db`select * from delivery_receipt`).toHaveLength(2);
			});
		});
		test("invalid later statuses cannot masquerade as settlement", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				await connect(s, answer(second))(2, prompts[1]);
				for (const status of ["", "unknown"]) {
					await expect(
						s.db`update dialogue set status=${status} where turn=2`,
					).rejects.toThrow();
				}
			});
		});
		test("a zero-cost first call cannot disguise a second model hold", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				const model = answer(second);
				let calls = 0;
				let replayed = false;
				await connect(s, {
					...model,
					async *stream(ctx, d) {
						const result = yield* model.stream(ctx, d);
						if (++calls === 1)
							return {
								actual: 0,
								decision: { kind: "effort" as const, level: "default" },
							};
						replayed = await connect(s, answer(first))(1, prompts[0]).then(
							() => true,
							() => false,
						);
						return result;
					},
				})(2, prompts[1]);
				expect(calls).toBe(2);
				expect(replayed).toBe(false);
			});
		});
		test("equal-cost operations remain distinct but duplicate usage blocks replay", async () => {
			await withDialogue(async (s) => {
				let calls = 0;
				const send = connect(
					s,
					scripted(() =>
						++calls === 1
							? { kind: "effort", level: "default" }
							: { kind: "answer", text: first },
					),
				);
				expect((await send(1, prompts[0])).spent).toBe(2);
				expect((await send(1, prompts[0])).spent).toBe(2);
				await s.db
					.unsafe(`alter view billing_usage rename to complete_usage;
 create view billing_usage as select * from complete_usage union all
 (select u.* from complete_usage u join commitment_effect f using(operation_id)
 where u.state='settled' and f.capability='compute' limit 1);`)
					.simple();
				await expect(send(1, prompts[0])).rejects.toThrow("Duplicate usage");
				expect(calls).toBe(2);
			});
		});
		test("both replay keys reject a later completion relabeled as waiting", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				const send = connect(s, answer(second));
				await send(2, prompts[1]);
				await s.db`update dialogue set status='waiting' where turn=2`;
				await expect(send(2, prompts[1])).rejects.toThrow();
				await expect(send(1, prompts[0])).rejects.toThrow();
			});
		});
		test("replay returns its original delivery during another billed turn", async () => {
			await withDialogue(async (s) => {
				const initial = await connect(s, answer(first))(1, prompts[0]);
				const model = answer(second);
				let replays = 0;
				let replay: unknown;
				const result = await connect(s, {
					...model,
					async *stream(ctx, d) {
						// The second inference has started but cannot settle until this returns.
						replay = await connect(
							s,
							scripted(() => {
								replays++;
								return wait;
							}),
						)(1, prompts[0]).catch((error) => error);
						return yield* model.stream(ctx, d);
					},
				})(2, prompts[1]);
				expect(replay).toEqual({
					...initial,
					events: ["request.replayed", "ledger.checked", "delivery.opened"],
					held: 1,
					pending: 1,
				});
				expect(replays).toBe(0);
				expect(result).toMatchObject({
					spent: 2,
					held: 0,
					pending: 0,
					grade: "passed",
				});
				expect(await s.db`select * from delivery_receipt`).toHaveLength(2);
			});
		});
		test("duplicate arrivals can only dispatch once", async () => {
			await withDialogue(async (s) => {
				let calls = 0;
				const send = () =>
					connect(
						s,
						scripted(() => {
							calls++;
							return { kind: "answer", text: first };
						}),
					)(1, prompts[0]);
				const results = await Promise.allSettled([send(), send()]);
				expect(results.some((x) => x.status === "fulfilled")).toBeTrue();
				expect(calls).toBe(1);
				expect(await s.db`select * from delivery_receipt`).toHaveLength(1);
			});
		});
		test("unknown session, gaps and cancellation never admit a request", async () => {
			await withDialogue(async (s) => {
				const model = answer(first);
				await expect(
					connect({ ...s, session: crypto.randomUUID() }, model)(1, prompts[0]),
				).rejects.toThrow();
				await expect(connect(s, model)(2, prompts[1])).rejects.toThrow();
				await expect(
					connect(s, model)(1, prompts[0], AbortSignal.abort()),
				).rejects.toThrow();
				expect(await s.db`select * from dialogue`).toHaveLength(0);
				expect(await s.db`select * from billing_usage`).toHaveLength(0);
			});
		});
		test("silence is observed separately from uncertain earlier answers", async () => {
			await withDialogue(async (s) => {
				const initial = await connect(
					s,
					answer(`${first} Refer to your notes.`),
				)(1, prompts[0]);
				expect(initial.grade).toBe("pending");
				const corrected = await connect(s, answer(second))(2, prompts[1]);
				expect(corrected.turnGrade).toBe("passed");
				expect(corrected.grade).toBe("pending");
				const quiet = await connect(
					s,
					scripted(() => wait),
				)(3, prompts[2]);
				expect(quiet).toMatchObject({
					text: null,
					operation: null,
					turnGrade: "passed",
					grade: "pending",
				});
			});
		});
		test("a matching goal name in another workspace gets no reply policy", async () => {
			await withDialogue(async (s) => {
				await s.db
					.unsafe(`create function copy_goal() returns trigger language plpgsql as $$
 begin
 insert into commitment_goal(person_id,workspace_id,goal_id,mandate,deadline,resource,ceiling)
 values(new.person_id,'other',new.goal_id,new.mandate,new.deadline,new.resource,new.ceiling);
 return new; end $$;
 create trigger copy_goal after insert on commitment_goal for each row
 when (new.workspace_id='space') execute function copy_goal();`)
					.simple();
				const receipt = await connect(s, answer(first))(1, prompts[0]);
				expect(receipt.text).toBe(first);
				const foreign = await s.db`select p.goal from commitment_goal g
 left join delivery_policy p on p.goal=g.id where g.workspace_id='other' and g.goal_id in
 (select x.goal_id from identity_execution x join dialogue d on d.execution=x.execution_id)`;
				expect(foreign).toHaveLength(1);
				expect(foreign[0].goal).toBeNull();
			});
		});
		test("losing the running request before local acceptance blocks delivery and retry", async () => {
			await withDialogue(async (s) => {
				await s.db
					.unsafe(`create function lose_request() returns trigger language plpgsql as $$
 begin delete from dialogue where execution=new.reply_execution; return new; end $$;
 create trigger lose_request after update of reply_execution on delivery_policy
 for each row when (new.reply_execution is not null) execute function lose_request();`)
					.simple();
				let calls = 0;
				const send = connect(
					s,
					scripted(() => {
						calls++;
						return { kind: "answer", text: first };
					}),
				);
				await expect(send(1, prompts[0])).rejects.toThrow();
				await s.db`drop trigger lose_request on delivery_policy`;
				await expect(send(1, prompts[0])).rejects.toThrow();
				expect(calls).toBe(1);
				expect(
					await s.db`select * from delivery_receipt where outcome='accepted'`,
				).toHaveLength(0);
			});
		});
		test("failed final verification cannot make a settled delivery replayable", async () => {
			await withDialogue(async (s) => {
				// Inject inconsistent history exactly when the bridge attempts settlement.
				await s.db
					.unsafe(`create function spoil() returns trigger language plpgsql as $$
 begin new.message='unexpected'; return new; end $$;
 create trigger spoil before update of status on dialogue for each row execute function spoil();`)
					.simple();
				const send = connect(s, answer(first));
				await expect(send(1, prompts[0])).rejects.toThrow();
				await s.db`drop trigger spoil on dialogue`;
				await expect(send(1, prompts[0])).rejects.toThrow("unfinished");
				await expect(send(2, prompts[1])).rejects.toThrow();
				expect(
					await s.db`select * from dialogue where status is not null`,
				).toHaveLength(0);
				expect(
					await s.db`select * from delivery_receipt where outcome='accepted'`,
				).toHaveLength(1);
			});
		});
		test("earlier replay refuses a later charge lost after failed verification", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				await s.db
					.unsafe(`create function spoil() returns trigger language plpgsql as $$
 begin new.message='unexpected'; return new; end $$;
 create trigger spoil before update of status on dialogue for each row execute function spoil();`)
					.simple();
				await expect(
					connect(s, answer(second))(2, prompts[1]),
				).rejects.toThrow();
				await s.db`drop trigger spoil on dialogue`;
				expect(
					await s.db`select * from delivery_receipt where outcome='accepted'`,
				).toHaveLength(2);
				await s.db
					.unsafe(`alter view billing_usage rename to complete_usage;
 create view billing_usage as select b.* from complete_usage b where not exists
 (select from dialogue d join identity_execution x on d.execution=x.execution_id
 where d.turn=2 and x.goal_id=b.goal_id);`)
					.simple();
				let calls = 0;
				const replay = connect(
					s,
					scripted(() => {
						calls++;
						return wait;
					}),
				);
				await expect(replay(1, prompts[0])).rejects.toThrow(
					"Unverified later turn",
				);
				expect(calls).toBe(0);
			});
		});
		test("an accepted stale answer fails the correction grade", async () => {
			await withDialogue(async (s) => {
				await connect(s, answer(first))(1, prompts[0]);
				const result = await connect(s, answer(first))(2, prompts[1]);
				expect(result.text).toBe(first);
				expect(result.grade).toBe("failed");
			});
		});
		for (const change of ["revision", "link", "session", "prior", "agent"]) {
			test(`reject stale ${change} before another inference`, async () => {
				await withDialogue(async (s) => {
					await connect(s, answer(first))(1, prompts[0]);
					if (change === "revision")
						await new Goals(s.db).steer(s.owner, 1, {
							outcome: "Replacement",
							deadline: new Date(Date.now() + 60000),
						});
					if (change === "link")
						await s.db`update identity_link set revoked_at=now()`;
					if (change === "session") await s.db`delete from "session"`;
					if (change === "prior")
						await s.db`update identity_goal set work=false where goal_id<>'goal'`;
					let calls = 0;
					const next = connect(
						change === "agent"
							? { ...s, owner: { ...s.owner, agentId: crypto.randomUUID() } }
							: s,
						scripted(() => {
							calls++;
							return wait;
						}),
					);
					await expect(next(1, prompts[0])).rejects.toThrow();
					await expect(next(2, prompts[1])).rejects.toThrow();
					expect(calls).toBe(0);
					expect(await s.db`select * from delivery_receipt`).toHaveLength(1);
				});
			});
		}
	},
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"dialogue CLI separates receipts and stops before an invalid correction",
	async () => {
		async function run(input: string) {
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					`${import.meta.dir}/dialogue.ts`,
					"--interactive",
				],
				{
					env: {
						PATH: process.env.PATH,
						MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
					},
					stdin: new Blob([input]),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [code, display, log] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			return { code, display, log };
		}
		const ok = await run("brief\r\ncorrect\nquiet\r\n");
		expect(ok.code).toBe(0);
		expect(ok.display).toBe(
			"Meeting room Juniper, 14:30 UTC.\nMeeting room Willow, 14:30 UTC.\n",
		);
		const rows = ok.log
			.trim()
			.split("\n")
			.map((line, i) => {
				const prompt = ["brief> ", "correct> ", "quiet> "][i];
				expect(line.startsWith(prompt)).toBeTrue();
				return JSON.parse(line.slice(prompt.length));
			});
		expect(
			rows.map((r) => [
				r.session === rows[0].session,
				r.turn,
				r.turnGrade,
				r.messages,
				r.liveContinuity,
			]),
		).toEqual([1, 2, 3].map((t) => [true, t, "passed", 2 * t - 1, "pending"]));
		const bad = await run("brief\nquiet\n");
		expect(bad.code).toBe(1);
		expect(bad.display).toBe("Meeting room Juniper, 14:30 UTC.\n");
		expect(bad.log).toContain("Dialogue incomplete");
	},
	30000,
);

for (const [fault, error] of [
	["missing charge", "Missing model settlement"],
	["missing hold", "Usage differs from receipts"],
] as const) {
	for (const replay of [false, true]) {
		test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
			`${replay ? "earlier replay" : "quiet settlement"} rejects ${fault}`,
			async () => {
				await withDialogue(async (s) => {
					await connect(s, answer(first))(1, prompts[0]);
					await connect(s, answer(second))(2, prompts[1]);
					let calls = 0;
					const send = connect(
						s,
						scripted(() => {
							calls++;
							return wait;
						}),
					);
					if (replay) {
						expect((await send(3, prompts[2])).spent).toBe(3);
						expect((await send(1, prompts[0])).spent).toBe(3);
					}
					const quiet = `exists(select from dialogue d join identity_execution x on d.execution=x.execution_id
 where d.turn=3 and d.status='waiting' and x.goal_id=b.goal_id)`;
					const projection =
						fault === "missing charge"
							? `select b.* from complete_usage b where not ${quiet}`
							: `select (case when ${quiet} then jsonb_populate_record(b, '{"held":null}'::jsonb) else b end).* from complete_usage b`;
					await s.db
						.unsafe(`alter view billing_usage rename to complete_usage;
 create view billing_usage as ${projection};`)
						.simple();
					if (replay) {
						await expect(send(1, prompts[0])).rejects.toThrow(error);
						expect(calls).toBe(1);
						return;
					}
					await expect(send(3, prompts[2])).rejects.toThrow(error);
					await expect(send(3, prompts[2])).rejects.toThrow("unfinished");
					expect(
						await s.db`select * from dialogue where status is not null`,
					).toHaveLength(2);
				});
			},
			30000,
		);
	}
}
test("a command mismatch consumes exactly the submitted line", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`import {readCommand} from ${JSON.stringify(`${import.meta.dir}/dialogue.ts`)}; console.log(readCommand("brief"),readCommand("correct"),readCommand("quiet"))`,
		],
		{
			stdin: new Blob(["incorrect command\ncorrect\nquiet\n"]),
			stdout: "pipe",
		},
	);
	expect(await new Response(child.stdout).text()).toBe("false true true\n");
	expect(await child.exited).toBe(0);
});
