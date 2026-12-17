// Only the local operator can bind a session or reopen a delivery. Eve sees
// commands and opaque call IDs. Mirla owns the transcript, model and ledger.
import assert from "node:assert/strict";
import { scripted, wait } from "../../apps/worker/handoff.ts";
import {
	connect,
	withDialogue,
} from "../../evals/personal/integration/dialogue.ts";
import { prompts } from "../../evals/personal/integration/dialogue-grade.ts";
import { serve } from "./serve.mjs";

function synthetic() {
	return scripted((ctx) => {
		const { dialogue } = JSON.parse(ctx.recent.at(-1));
		const message = dialogue.at(-1).text;
		if (message === prompts[2]) return wait;
		const time = dialogue[0].text.match(/\d+:\d+ UTC/)[0];
		const room = message.match(/room (?:to )?(\w+)/)[1];
		return { kind: "answer", text: `Room ${room}, ${time}.` };
	});
}

export async function runTerminal(makeModel = synthetic) {
	await withDialogue(async (s) => {
		let session;
		let closed = false;
		const expected = [];
		const receipts = [];
		const deny = () => Response.json({}, { status: 403 });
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
			if (
				!Number.isInteger(turn) ||
				turn < 1 ||
				turn > 3 ||
				typeof callId !== "string" ||
				!callId.trim()
			)
				return deny();
			const prompt = prompts[turn - 1];
			if (path === "/control/v1/operation") {
				if (
					body.principal !== "mirla-compat:user:principal-a" ||
					turn !== receipts.length + 1 ||
					receipts.some((r) => !r.released || r.callId === callId)
				)
					return deny();
				const result = await connect(s, makeModel())(turn, prompt, signal);
				receipts.push({ callId, result });
				return Response.json({ callId });
			}
			const record = receipts[turn - 1];
			if (
				path !== "/control/v1/release" ||
				record?.callId !== callId ||
				turn !== receipts.length ||
				record.released
			)
				return deny();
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
			assert.equal(checked.grade, "passed");
			assert.equal(checked.turnGrade, "passed");
			expected.push({ role: "user", text: prompt });
			assert.deepEqual(checked.history, expected);
			if (checked.text !== null)
				expected.push({ role: "assistant", text: checked.text });
			record.released = true;
			const { history, ...receipt } = checked;
			return Response.json({
				callId,
				events,
				messages: history.length,
				...receipt,
			});
		}
		await serve(route, () => {
			closed = true;
		});
	});
}
if (import.meta.main) await runTerminal();
