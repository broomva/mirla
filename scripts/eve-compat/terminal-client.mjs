import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { messages, validOperationId, validSpend } from "./free-input.mjs";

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

export async function run(
	client,
	command,
	restart,
	denyOther,
	dogfood = false,
	free = false,
	itinerary = false,
	reconnect,
) {
	try {
		await replay(
			client,
			command,
			restart,
			denyOther,
			dogfood,
			free,
			itinerary,
			reconnect,
		);
	} finally {
		if (interactive || free) process.stdin.destroy();
	}
}

async function sendAndStop(connection, session, message) {
	const worker = new Worker(
		new URL("./interrupted-client.mjs", import.meta.url),
		{
			workerData: { ...connection, session, message },
			env: {},
			execArgv: [],
		},
	);
	let timer;
	try {
		return await new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(Error("Eve sender timed out")), 15000);
			worker.once("message", resolve);
			worker.once("error", () => reject(Error("Eve sender failed")));
			worker.once("exit", () => reject(Error("Eve sender exited early")));
		});
	} finally {
		clearTimeout(timer);
		await worker.terminate();
	}
}

// A lost write acknowledgement can only be reconciled by reading the
// surviving bridge. Never retry the write or print a fallback locally.
export async function confirmOutput(admin, key, dialogue, operation, text) {
	if (text !== null) {
		const digest = createHash("sha256").update(`${text}\n`).digest("hex");
		try {
			await admin("display", { ...key, operation, digest });
		} catch {
			// The bridge may have written before the transport failed.
		}
	}
	try {
		const { status, data } = await admin("output", key);
		if (
			status === 200 &&
			data.session === dialogue &&
			data.turn === key.turn &&
			data.callId === key.callId &&
			data.operation === operation &&
			data.output === (operation === null ? "silent" : "confirmed")
		)
			return data.output;
	} catch {
		// A missing witness leaves the delivery unknown.
	}
	throw Error("Terminal output unknown");
}

async function replay(
	client,
	command,
	restart,
	denyOther,
	dogfood = false,
	free = false,
	itinerary = false,
	reconnect,
) {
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
	const reads = new Set();
	const calls = new Set();
	const transcript = [];
	let previousSpend = 0;
	let turn = 0;
	const inputs = free ? messages(process.stdin) : ["brief", "correct", "quiet"];
	if (free && interactive)
		process.stderr.write(
			"Synthetic messages only. Enter up to six lines, EOF to finish.\n",
		);
	for await (const line of inputs) {
		turn++;
		if (!free) await confirm(line, bytes);
		if (turn > 1) await restart();
		const message = free ? `turn-${turn}` : line;
		if (free)
			assert.equal((await admin("input", { turn, message: line })).status, 200);
		await denyOther(session.id);
		const interrupted = reconnect
			? await sendAndStop(reconnect, session.id, message)
			: undefined;
		const attached = client().sessions.attach(session.id);
		const result = reconnect
			? interrupted
			: await (await attached.send(message)).result(deadline());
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
		if (reconnect) {
			assert.equal(
				(await admin("resume", { turn, callId: "wrong" })).status,
				403,
			);
			const resumed = await admin("resume", key);
			if (
				resumed.status === 422 &&
				resumed.data.withheld === "recovery_pending"
			) {
				process.stderr.write(
					`${JSON.stringify({ turn, withheld: "recovery_pending" })}\n`,
				);
				throw Error("Local recovery pending");
			}
			assert.equal(resumed.status, 200);
			assert.deepEqual(resumed.data, { callId });
		}
		let output = "unknown";
		let reported = false;
		try {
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
				reported = true;
				throw Error("Local reply withheld");
			}
			assert.equal(released.status, 200);
			const { text, transcriptHash, ...r } = released.data;
			if (free) {
				transcript.push({ role: "user", text: line });
				if (text !== null) transcript.push({ role: "assistant", text });
				assert(
					transcriptHash ===
						createHash("sha256")
							.update(JSON.stringify(transcript))
							.digest("hex"),
					"Transcript mismatch",
				);
			}
			assert.equal(r.session, binding.data.dialogue);
			assert.equal(r.callId, callId);
			assert.equal(r.turn, turn);
			assert.equal(r.messages, turn + ops.size);
			const silent = free ? text === null : turn === 3;
			if (free) {
				assert.equal(r.grade, "pending");
				assert.equal(r.turnGrade, "pending");
			}
			if (!free) assert.equal(r.spent, turn);
			else {
				assert(validSpend(previousSpend, r.spent));
				if (reconnect?.portable && reconnect.interruptFirstRead)
					assert.equal(r.spent, previousSpend + (r.readId ? 3 : 1));
				previousSpend = r.spent;
			}
			assert.equal(r.held, 0);
			assert.equal(r.pending, 0);
			if (dogfood) {
				for (const g of [r.grade, r.turnGrade])
					assert(["passed", "pending", "failed"].includes(g));
			} else {
				assert.equal(r.grade, "passed");
				assert.equal(r.turnGrade, "passed");
			}
			if (itinerary && r.readId !== null) {
				assert(validOperationId(r.readId), "Invalid read operation ID");
				assert(!reads.has(r.readId) && !ops.has(r.readId));
				reads.add(r.readId);
			} else assert.equal(r.readId, itinerary ? null : undefined);
			const recovered = reconnect && r.events.includes("model.reconciled");
			if (recovered) assert(r.readId);
			if (reconnect?.interruptFirstRead && r.readId)
				assert.equal(
					recovered,
					reads.size === 1,
					"Expected first read alone to reconcile",
				);
			assert.deepEqual(r.events, [
				...(recovered
					? ["workspace.read.verified", "history.opened", "model.reconciled"]
					: [
							"request.accepted",
							"history.opened",
							"model.started",
							"model.finished",
							...(r.readId
								? [
										"workspace.read",
										"history.opened",
										"model.started",
										"model.finished",
									]
								: []),
						]),
				"worker.returned",
				"ledger.checked",
				silent ? "silence.checked" : "delivery.opened",
			]);
			assert.equal((await admin(action, key)).status, 403);
			if (reconnect) assert.equal((await admin("resume", key)).status, 403);
			if (silent) {
				assert(text === null);
				assert.equal(r.operation, null);
			} else {
				assert(validOperationId(r.operation), "Invalid delivery operation ID");
				assert(!ops.has(r.operation) && !reads.has(r.operation));
				ops.add(r.operation);
				assert(typeof text === "string" && /^[ -~]{1,240}$/.test(text));
				if (!reconnect) writeFileSync(3, `${text}\n`);
			}
			if (reconnect)
				output = await confirmOutput(
					admin,
					key,
					binding.data.dialogue,
					r.operation,
					text,
				);
			process.stderr.write(
				`${JSON.stringify({
					...r,
					...(reconnect ? { output } : {}),
					mode: reconnect
						? reconnect.portable
							? "portable-reconnect"
							: "reconnect"
						: itinerary
							? "itinerary"
							: free
								? "free"
								: dogfood
									? "observation"
									: "calibration",
					eveSession: session.id,
					delivery: result.deliveryId,
					turnId,
					liveContinuity: "pending",
				})}\n`,
			);
		} catch (error) {
			if (reconnect && !reported) {
				process.stderr.write(`${JSON.stringify({ turn, callId, output })}\n`);
			}
			throw error;
		}
	}
	if (free) assert(turn > 0, "Expected a synthetic message");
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
