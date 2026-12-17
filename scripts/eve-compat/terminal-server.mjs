// Only the local operator can bind a session or reopen a delivery. Eve sees
// commands and opaque call IDs. Mirla owns the transcript, model and ledger.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { scripted, wait } from "../../apps/worker/handoff.ts";
import {
	connect,
	reconcileDialogue,
	withDialogue,
} from "../../evals/personal/integration/dialogue.ts";
import { prompts } from "../../evals/personal/integration/dialogue-grade.ts";
import { validMessage, validSpend } from "./free-input.mjs";
import { serve } from "./serve.mjs";
import { terminalSink } from "./terminal-sink.mjs";

function synthetic(dogfood) {
	return scripted((ctx) => {
		const { dialogue } = JSON.parse(ctx.recent.at(-1));
		const message = dialogue.at(-1).text;
		if (message === prompts[2]) return wait;
		const time = dialogue[0].text.match(/\d+:\d+ UTC/)[0];
		const room = message.match(/room (?:to )?(\w+)/)[1];
		const note =
			dogfood && message === prompts[0]
				? " No update to calendar entries."
				: "";
		return { kind: "answer", text: `Room ${room}, ${time}.${note}` };
	});
}

export function terminalRoute(s, makeModel, dogfood = false, lookup, write) {
	if (lookup !== undefined)
		assert(
			typeof lookup === "function" &&
				typeof write === "function" &&
				dogfood === true &&
				s.free === true &&
				s.source,
		);
	if (write !== undefined) assert(lookup && typeof write === "function");
	let session;
	let staged;
	const free = s.free === true;
	let closed = false;
	let busy = false;
	const expected = [];
	const receipts = [];
	const deny = () =>
		Response.json({ withheld: "request_denied" }, { status: 403 });
	const withhold = (reason, grades = {}) =>
		Response.json({ withheld: reason, ...grades }, { status: 422 });
	async function reopen(record, turn, prompt, signal) {
		const { events, ...original } = record.result;
		const { events: replay, ...checked } = await connect(
			s,
			scripted(() => {
				throw Error("Unexpected inference");
			}),
		)(turn, prompt, signal);

		assert.deepEqual(checked, original);
		assert.deepEqual(replay, [
			"request.replayed",
			"ledger.checked",
			events.at(-1),
		]);
		return { events, checked };
	}
	async function route(path, body, signal) {
		if (closed) return deny();
		if (
			path === "/control/v1/bind" &&
			!session &&
			typeof body.session === "string" &&
			body.session.trim()
		) {
			session = body.session;
			return Response.json({ dialogue: s.session });
		}
		if (!session || body.session !== session) return deny();
		const { turn, callId } = body;
		if (free && path === "/control/v1/input") {
			if (
				!dogfood ||
				staged !== undefined ||
				turn !== receipts.length + 1 ||
				turn > 6 ||
				receipts.some((r) => !r.released || r.sink?.status() === "unknown") ||
				!validMessage(body.message)
			)
				return deny();
			// Fixture maintenance belongs to the signed operator, outside the tool.
			if (s.source && turn === 2) await s.source.correct();
			staged = { turn, message: body.message };
			return Response.json({ turn });
		}
		if (
			!Number.isInteger(turn) ||
			turn < 1 ||
			turn > (free ? 6 : 3) ||
			typeof callId !== "string" ||
			!callId.trim()
		)
			return deny();
		const record = receipts[turn - 1];
		if (path === "/control/v1/output" || path === "/control/v1/display") {
			if (!record?.sink || record.callId !== callId || turn !== receipts.length)
				return deny();
			const { operation, history, text } = record.result;
			const display = path === "/control/v1/display";
			if (
				display &&
				(text === null ||
					record.attempted ||
					body.operation !== operation ||
					body.digest !==
						createHash("sha256").update(`${text}\n`).digest("hex"))
			)
				return deny();
			try {
				// Never accept a caller's claim that an observation was printed.
				await reopen(record, turn, history.at(-1).text, signal);
				if (closed || signal?.aborted) return deny();
				if (display) {
					record.attempted = true;
					record.sink.commit();
				}
				return Response.json({
					session: s.session,
					turn,
					callId,
					operation,
					output: record.sink.status(),
				});
			} catch (error) {
				if (signal?.aborted && error === signal.reason) return deny();
				closed = true;
				return withhold("verification_failed");
			}
		}
		const prompt = free
			? staged?.turn === turn
				? staged.message
				: undefined
			: prompts[turn - 1];
		if (prompt === undefined) return deny();
		if (path === "/control/v1/operation") {
			if (
				body.principal !== "mirla-compat:user:principal-a" ||
				turn !== receipts.length + 1 ||
				receipts.some((r) => !r.released || r.callId === callId)
			)
				return deny();
			let result;
			try {
				result = await connect(s, makeModel())(turn, prompt, signal);
			} catch (error) {
				// The opaque acknowledgement only records admission. The operator
				// must resolve the original call before observing any local output.
				if (
					!lookup ||
					!(error instanceof assert.AssertionError) ||
					error.message !== "Unsettled dialogue turn"
				)
					throw error;
			}
			if (closed) return deny();
			receipts.push({ callId, result });
			return Response.json({ callId });
		}
		if (lookup && path === "/control/v1/resume") {
			if (
				turn !== receipts.length ||
				record?.callId !== callId ||
				record.released
			)
				return deny();
			if (!record.result) {
				const recovery = await reconcileDialogue(s, turn, lookup);
				if (closed) return deny();
				if (recovery.status !== "reconciled")
					return withhold("recovery_pending");
				record.result = recovery.result;
			}
			return Response.json({ callId });
		}
		if (!record?.result) return deny();
		if (
			(path !== "/control/v1/release" &&
				!(dogfood === true && path === "/control/v1/observe")) ||
			record?.callId !== callId ||
			turn !== receipts.length ||
			record.released
		)
			return deny();
		try {
			const { events, checked } = await reopen(record, turn, prompt, signal);
			if (closed) return deny();
			const user = { role: "user", text: prompt };
			assert.deepEqual(checked.history, [...expected, user]);
			assert.equal(checked.session, s.session);
			assert.equal(checked.turn, turn);
			if (!free) assert.equal(checked.spent, turn);
			else {
				const previous = turn === 1 ? 0 : receipts[turn - 2].result.spent;
				assert(validSpend(previous, checked.spent));
			}
			assert.equal(checked.held, 0);
			assert.equal(checked.pending, 0);
			const { grade, turnGrade, text, operation } = checked;
			const grades = { grade, turnGrade };
			for (const g of [grade, turnGrade])
				assert(["passed", "pending", "failed"].includes(g));
			if (
				(free ? text === null : turn === 3)
					? text !== null || operation !== null
					: typeof operation !== "string" || !operation.trim() || text === null
			)
				return withhold("unexpected_delivery", grades);
			if (
				text !== null &&
				(typeof text !== "string" || !/^[ -~]{1,240}$/.test(text))
			)
				return withhold("unsafe_text", grades);
			if (
				path === "/control/v1/release" &&
				(grade !== "passed" || turnGrade !== "passed")
			)
				return withhold(
					[grade, turnGrade].includes("failed")
						? "grade_failed"
						: "grade_pending",
					grades,
				);
			expected.push(user);
			if (checked.text !== null)
				expected.push({ role: "assistant", text: checked.text });
			if (write) record.sink = terminalSink(text, write);
			record.released = true;
			staged = undefined;
			const { history, spent, held, pending } = checked;
			return Response.json({
				callId,
				events,
				messages: history.length,
				...(s.source ? { readId: checked.readId } : {}),
				...(free
					? {
							transcriptHash: createHash("sha256")
								.update(JSON.stringify(expected))
								.digest("hex"),
						}
					: {}),
				session: checked.session,
				turn,
				spent,
				held,
				pending,
				text,
				operation,
				grade,
				turnGrade,
			});
		} catch {
			closed = true;
			return withhold("verification_failed");
		}
	}
	return {
		async route(path, body, signal) {
			if (busy) return deny();
			busy = true;
			try {
				return await route(path, body, signal);
			} finally {
				busy = false;
			}
		},
		close: () => {
			closed = true;
		},
	};
}

export async function runTerminal(
	makeModel,
	{
		dogfood = false,
		free = false,
		itinerary = false,
		portable = false,
		lookup,
	} = {},
) {
	assert.equal(typeof dogfood, "boolean");
	assert(typeof free === "boolean" && (!free || dogfood));
	assert.equal(typeof portable, "boolean");
	if (portable)
		assert(
			free &&
				itinerary === true &&
				typeof lookup === "function" &&
				typeof makeModel === "function",
		);
	await withDialogue(
		async (s) => {
			const { route, close } = terminalRoute(
				s,
				makeModel ?? (() => (free ? offlineModel() : synthetic(dogfood))),
				dogfood,
				lookup,
				lookup ? (bytes) => writeSync(3, bytes) : undefined,
			);
			await serve(route, close);
		},
		{ free, itinerary, portable },
	);
}
function offlineModel(portable = false) {
	return scripted((ctx) => {
		const { dialogue } = JSON.parse(ctx.recent.at(-1));
		const last = dialogue.at(-1).text;
		if (/no reply|stay quiet/i.test(last)) return wait;
		if (
			ctx.capabilities.includes("workspace.read") &&
			/itinerary/i.test(last)
		) {
			if (!ctx.evidence.length)
				return {
					kind: "call",
					name: "workspace.read",
					input: portable
						? JSON.stringify({ revisionId: ctx.assignment.inputs.itinerary })
						: "{}",
				};
			if (portable) {
				const feedback = JSON.parse(ctx.recent.at(-2));
				assert.equal(feedback.name, "workspace.read");
				assert.equal(
					feedback.untrusted.revisionId,
					ctx.assignment.inputs.itinerary,
				);
				assert.deepEqual(JSON.parse(ctx.evidence[0]), {
					name: "workspace.read",
					id: feedback.id,
					status: "private",
				});
				return { kind: "answer", text: feedback.untrusted.text };
			}
			return {
				kind: "answer",
				text: JSON.parse(ctx.evidence[0]).untrusted.text,
			};
		}
		const label = dialogue
			.filter((m) => m.role === "user")
			.map((m) => /label (?:is |to )([A-Za-z]{1,32})\b/.exec(m.text)?.[1])
			.filter(Boolean)
			.at(-1);
		return {
			kind: "answer",
			text: label ? `Label: ${label}.` : "Synthetic message received.",
		};
	});
}
// An independent in-memory adapter receipt survives the sending client.
// Simulate loss of the first post-read decision before the worker sees it.
function interruptedAdapter(portable) {
	const receipts = new Map();
	return {
		lookup: async (id) => receipts.get(id) ?? null,
		makeModel() {
			const model = offlineModel(portable);
			const stream = model.stream;
			model.stream = async function* (ctx, dispatch) {
				const result = yield* stream(ctx, dispatch);
				if (ctx.evidence.length && !receipts.size) {
					receipts.set(dispatch.id, {
						...result,
						operation: dispatch.id,
						profile: model.profile,
						readEvidence: ctx.evidence[0],
						...(portable
							? {
									feedbackDigest: createHash("sha256")
										.update(ctx.recent.at(-2))
										.digest("hex"),
								}
							: {}),
						history: JSON.parse(ctx.recent.at(-1)).dialogue,
					});
					throw Error("Synthetic adapter interruption");
				}
				return result;
			};
			return model;
		},
	};
}
if (import.meta.main) {
	const flag = process.argv[2];
	assert(
		process.argv.length <= 3 &&
			[
				undefined,
				"--dogfood",
				"--free",
				"--read",
				"--reconnect",
				"--portable",
			].includes(flag),
	);
	const portable = flag === "--portable";
	const adapter =
		portable || flag === "--reconnect"
			? interruptedAdapter(portable)
			: undefined;
	await runTerminal(adapter?.makeModel, {
		portable,
		lookup: adapter?.lookup,
		dogfood: !!flag,
		free: flag === "--free" || flag === "--read" || !!adapter,
		itinerary: flag === "--read" || !!adapter,
	});
}
