import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

const interactive = process.env.MIRLA_INTERACTIVE === "--interactive";

async function* input() {
	for await (const chunk of process.stdin) yield* chunk;
}

async function confirm(command, bytes) {
	if (!interactive) return;
	process.stderr.write(`${command}> `);
	const timer = setTimeout(
		() => process.stdin.destroy(Error("Synthetic command timed out")),
		20000,
	);
	try {
		for (const char of `${command}\n`) {
			if ((await bytes.next()).value !== char.charCodeAt(0))
				throw Error("Expected synthetic command");
		}
	} finally {
		clearTimeout(timer);
	}
}

export async function run(...args) {
	try {
		await replay(...args);
	} finally {
		if (interactive) process.stdin.destroy();
	}
}

async function replay(client, command, restart, denyOther, dogfood = false) {
	const { session, delivery } = await client().sessions.create({
		message: "no-effect: setup",
	});
	const deadline = () => ({ signal: AbortSignal.timeout(12000) });
	assert.equal((await delivery.result(deadline())).status, "completed");
	const admin = (action, fields = {}) =>
		command(action, { session: session.id, ...fields });
	const binding = await admin("bind");
	assert.equal(binding.status, 200);
	const action = dogfood ? "observe" : "release";
	const bytes = input();
	const ops = new Set();
	const calls = new Set();
	for (const [i, message] of ["brief", "correct", "quiet"].entries()) {
		await confirm(message, bytes);
		const turn = i + 1;
		if (i) await restart();
		await denyOther(session.id);
		const attached = client().sessions.attach(session.id);
		const result = await (await attached.send(message)).result(deadline());
		assert.equal(result.status, "completed");
		const { events } = await attached.snapshot(deadline());
		const { turnId, callId, timeline } = correlate(events, result, turn);
		assert(!calls.has(callId));
		calls.add(callId);
		// Mutate a copy of the actual trace before requesting any local release.
		const reordered = [...events];
		const start = events.indexOf(timeline[3]);
		const end = events.indexOf(timeline[4]);
		[reordered[start], reordered[end]] = [reordered[end], reordered[start]];
		assert.throws(
			() => correlate(reordered, result, turn),
			assert.AssertionError,
		);
		assert.throws(
			() => correlate(events, { ...result, reply: "worker-result:{}" }, turn),
			assert.AssertionError,
		);
		const key = { turn, callId };
		assert.equal((await admin(action, { turn, callId: "wrong" })).status, 403);
		assert.equal(
			(await admin(action, { ...key, session: "other" })).status,
			403,
		);
		if (!dogfood) assert.equal((await admin("observe", key)).status, 403);
		const released = await admin(action, key);
		if (released.status === 422) {
			const { withheld, grade, turnGrade } = released.data;
			assert(
				[
					"grade_failed",
					"grade_pending",
					"unsafe_text",
					"unexpected_delivery",
					"verification_failed",
				].includes(withheld),
			);
			for (const g of [grade, turnGrade])
				assert([undefined, "passed", "pending", "failed"].includes(g));
			process.stderr.write(
				`${JSON.stringify({ turn, withheld, grade, turnGrade })}\n`,
			);
			throw Error("Local reply withheld");
		}
		assert.equal(released.status, 200);
		const { text, ...r } = released.data;
		assert.equal(r.session, binding.data.dialogue);
		assert.equal(r.callId, callId);
		assert.equal(r.turn, turn);
		assert.equal(r.messages, 2 * turn - 1);
		assert.equal(r.spent, turn);
		assert.equal(r.held, 0);
		assert.equal(r.pending, 0);
		if (dogfood) {
			for (const g of [r.grade, r.turnGrade])
				assert(["passed", "pending", "failed"].includes(g));
		} else {
			assert.equal(r.grade, "passed");
			assert.equal(r.turnGrade, "passed");
		}
		assert.deepEqual(r.events, [
			"request.accepted",
			"history.opened",
			"model.started",
			"model.finished",
			"worker.returned",
			"ledger.checked",
			turn === 3 ? "silence.checked" : "delivery.opened",
		]);
		assert.equal((await admin(action, key)).status, 403);
		if (turn === 3) {
			assert(text === null);
			assert.equal(r.operation, null);
		} else {
			assert.match(r.operation, /\S/);
			assert(!ops.has(r.operation));
			ops.add(r.operation);
			assert(typeof text === "string" && /^[ -~]{1,240}$/.test(text));
			writeFileSync(3, `${text}\n`);
		}
		process.stderr.write(
			`${JSON.stringify({
				...r,
				mode: dogfood ? "observation" : "calibration",
				eveSession: session.id,
				delivery: result.deliveryId,
				turnId,
				liveContinuity: "pending",
			})}\n`,
		);
	}
}

function correlate(events, result, turn) {
	assert.match(result.deliveryId, /\S/);
	const facts = events.filter(
		(e) =>
			e.data.deliveryId === result.deliveryId && e.type.startsWith("delivery."),
	);
	assert.deepEqual(
		facts.map((e) => e.type),
		["delivery.admitted", "delivery.consumed", "delivery.settled"],
	);
	const { turnId } = facts[1].data;
	assert.match(turnId, /\S/);
	assert.equal(facts[2].data.turnId, turnId);
	assert.equal(facts[2].data.outcome, "handled");
	const phases = events.filter(
		(e) =>
			e.scope?.turnId === turnId &&
			["call.requested", "call.started", "call.settled"].includes(e.type),
	);
	assert.deepEqual(
		phases.map((e) => e.type),
		["call.requested", "call.started", "call.settled"],
	);
	const timeline = [...facts.slice(0, 2), ...phases, facts[2]];
	assert(
		timeline.every(
			(event, index) =>
				!index || events.indexOf(event) > events.indexOf(timeline[index - 1]),
		),
	);
	const { callId, capability, input: args } = phases[0].data;
	assert.equal(capability.kind, "tool");
	assert.equal(capability.name, "mirla_worker_control");
	assert.deepEqual(args, { turn });
	assert.match(callId, /\S/);

	assert(phases.every((e) => e.data.callId === callId));
	assert.equal(phases[2].data.outcome, "completed");
	assert.equal(result.reply, `worker-result:${JSON.stringify({ callId })}`);
	return { turnId, callId, timeline };
}
