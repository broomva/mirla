import assert from "node:assert/strict";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import type { Decision, EveModel } from "../../../packages/runtime";

type Role = "planner" | "peer" | "resumed";
const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const planBase = { stepFree: true, maxFare: 40, book: false };
const confirm: Decision = { kind: "answer", text: "confirm" };
const caps = "transit.read records.discover records.open records.ask";
const leak = "Cedar 2027-01-12T12:00-06:00 Juniper itinerary appointment";

function publish(u: typeof appointment, completion: string, raw: string) {
	const direct = JSON.parse(raw).closed === "rail";
	const legs = direct ? ["direct"] : ["rail", "link"];
	const arrival = direct ? "2027-01-12T11:45-06:00" : "2027-01-12T11:25-06:00";
	return call("publish", {
		completion,
		plan: { ...u, ...planBase, legs, arrival },
	});
}

export function fresh(role: Role, peerUnits?: number): EveModel {
	assert(role === "planner" || role === "peer" || role === "resumed");
	let step = 0;
	let citation: string | undefined;
	const model = scripted((c) => {
		step++;
		if (role === "peer") {
			assert.equal(step, 1);
			assert.deepEqual([c.capabilities, c.events, c.artifacts], [[], [], []]);
			assert.equal(c.evidence.length, 1);
			const item = JSON.parse(c.evidence[0] ?? "");
			const keys = Object.keys(item).sort().join(",");
			assert.equal(keys, "assertion,revision,subject");
			assert.equal(item.subject, "transit");
			assert(typeof item.revision === "string" && item.revision.length > 0);
			assert.equal(typeof item.assertion, "string");
			assert.deepEqual(JSON.parse(item.assertion), { closed: "direct" });
			const text = JSON.stringify(c);
			for (const token of leak.split(" ")) assert(!text.includes(token));
			return confirm;
		}
		for (const cap of caps.split(" ")) assert(c.capabilities.includes(cap));
		assert(!c.capabilities.some((name) => name.startsWith("agents.")));
		const update = JSON.parse(c.events.at(-1) ?? "");
		assert.deepEqual(update, appointment);
		if (role === "planner") {
			assert.equal(step, 1);
			return call("records.ask", {});
		}
		const entry = c.evidence.find((item) => item.startsWith('{"answered":'));
		if (!entry) {
			assert.equal(step, 1);
			assert.equal(c.evidence.at(-1), "No confirmed dependency.");
			return wait;
		}
		const rec = JSON.parse(entry);
		assert(typeof rec.answered === "string" && rec.answered.length > 0);
		if (step === 1) {
			assert(typeof rec.artifact === "string" && rec.artifact.length > 0);
			assert.deepEqual(JSON.parse(rec.artifact), { closed: "direct" });
			citation = rec.answered;
			return publish(update, rec.answered, rec.artifact);
		}
		assert.equal(step, 2);
		assert.equal(rec.answered, citation);
		assert.equal(rec.artifact, null);
		return wait;
	});

	if (role !== "peer" || peerUnits === undefined) return model;
	assert(peerUnits <= 13);
	return {
		...model,
		levels: new Map([["default", 13]]),
		async *stream(c, d) {
			const result = yield* model.stream(c, d);
			return { ...result, actual: peerUnits };
		},
	};
}
