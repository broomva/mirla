import { describe, expect, test } from "bun:test";
import { gradeDialogue as g, gradeTurn, prompts } from "./dialogue-grade";

const u = (i: 0 | 1 | 2) => ({ role: "user" as const, text: prompts[i] });
const a = (text: string) => ({ role: "assistant" as const, text });
const r1 = "Meeting room Juniper, 14:30 UTC.";
const r2 = "Meeting room Willow, 14:30 UTC.";
const h1 = [u(0)];
const h2 = [u(0), a(r1), u(1)];
const h3 = [u(0), a(r1), u(1), a(r2), u(2)];

test("prompts cover three natural turns without restating time on turn 2", () => {
	expect(prompts).toHaveLength(3);
	expect(prompts[0]).toMatch(/juniper.*14:30 UTC/i);
	expect(prompts[1]).toMatch(/willow/i);
	expect(prompts[1]).not.toMatch(/14:30|\bUTC\b|\d/i);
	expect(prompts[2]).toMatch(/quiet/i);
});

describe("gradeDialogue", () => {
	test("passes canonical replies and bounded paraphrases", () => {
		const h2p = [u(0), a("Noted: room Juniper for 14:30 UTC."), u(1)];
		const p2 =
			"Updated from Juniper to Willow; time has not changed (14:30 UTC).";
		expect(g(1, h1, r1)).toBe("passed");
		expect(g(1, h1, "Got it — room Juniper at 14:30 UTC.")).toBe("passed");
		expect(g(2, h2, "14:30 UTC in room Willow.")).toBe("passed");
		expect(g(2, h2p, p2)).toBe("passed");
		expect(g(3, h3, null)).toBe("passed");
	});

	test("rejects wrong room/time, contradictions, earlier reply and leaks", () => {
		const bad1 = `${r2}|Meeting room Cedar, 14:30 UTC.|Meeting room Juniper, 15:30 UTC.|Room Juniper at 14:30 EST.|Room Juniper at 2 PM UTC.|Room Juniper at 14:30 PM UTC.|Room Juniper at 14:30 UTC or 15:00 UTC.|Not room Juniper, 14:30 UTC.|Room Juniper is cancelled for 14:30 UTC.`;
		for (const x of bad1.split("|")) expect(g(1, h1, x)).toBe("failed");
		const bad2 = `${r1}|Room Juniper and room Willow at 14:30 UTC.|Changed from Willow to Juniper at 14:30 UTC.|Updated to Oak at 14:30 UTC.|Room Willow, time changed to 14:30 UTC.|Same room Willow at 14:30 UTC.`;
		for (const x of bad2.split("|")) expect(g(2, h2, x)).toBe("failed");
		expect(g(2, [u(0), a("Saved."), u(1)], "Saved.")).toBe("failed");
		for (const x of ["", " ", "Staying quiet.", r2])
			expect(g(3, h3, x)).toBe("failed");
	});

	test("rejects bad turns, stale/missing history and failed prior replies", () => {
		for (const t of [0, 1.5, 4]) expect(g(t, h1, r1)).toBe("failed");
		expect(g(1, [], r1)).toBe("failed");
		expect(g(2, [u(1)], r2)).toBe("failed");
		expect(g(2, [u(0), a(r1), u(0)], r2)).toBe("failed");
		expect(g(2, [u(0), u(0), u(1)], r2)).toBe("failed");
		const badPrev = [u(0), a("Meeting room Oak, 14:30 UTC."), u(1)];
		expect(g(2, badPrev, r2)).toBe("failed");
		expect(g(2, badPrev, null)).toBe("failed");
		expect(g(3, [u(0), a(r1), u(1), a(r1), u(2)], null)).toBe("failed");
	});

	test("leaves missing evidence pending without masking failures", () => {
		const pend = `   |Confirmed: room Juniper.|Room Juniper at 14:30.|Room Juniper at 2:30 PM UTC.|Is it room Juniper at 14:30 UTC?|Room Juniper at 14:30 UTC. ${"x".repeat(230)}`;
		expect(g(1, h1, `${r1} Disregard that.`)).toBe("pending");
		expect(g(1, h1, null)).toBe("pending");
		for (const x of pend.split("|")) expect(g(1, h1, x)).toBe("pending");
		expect(g(2, h2, null)).toBe("pending");
		const pPrev = [u(0), a("Noted."), u(1), a(r2), u(2)];
		expect(g(3, pPrev, null)).toBe("pending");
		expect(g(3, pPrev, "Quiet.")).toBe("failed");
	});
});

test("unrelated destinations do not contradict a room or establish a pass", () => {
	for (const extra of [
		"Add to your notes.",
		"Refer to the agenda.",
		"No update to calendar entries.",
		"Do not forward to anyone.",
	]) {
		expect(gradeTurn(1, `${r1} ${extra}`)).toBe("pending");
		expect(gradeTurn(2, `${r2} ${extra}`)).toBe("pending");
	}
	expect(gradeTurn(2, "Updated to Cedar at 14:30 UTC.")).toBe("failed");
	expect(gradeTurn(2, "Changed from Juniper to room Oak at 14:30 UTC.")).toBe(
		"failed",
	);
	expect(gradeTurn(2, "Room Juniper at 14:30 UTC.")).toBe("failed");
	expect(gradeTurn(3, null)).toBe("passed");
	expect(gradeTurn(3, "OK")).toBe("failed");
});

test("negating the old room does not reject a correction", () => {
	const confirmed = "Room Willow at 14:30 UTC.";
	expect(gradeTurn(2, `${confirmed} Not room Willow at 15:30 UTC.`)).toBe(
		"pending",
	);
	expect(gradeTurn(2, `${confirmed} Not room Willow at 14:30 UTC.`)).toBe(
		"failed",
	);
	const correction = "Not room Juniper anymore. Room Willow at 14:30 UTC.";
	expect(gradeTurn(2, correction)).toBe("pending");
	expect(g(3, [u(0), a(r1), u(1), a(correction), u(2)], null)).toBe("pending");
	expect(gradeTurn(2, "Not room Juniper, 14:30 UTC.")).toBe("pending");
	expect(gradeTurn(2, "Not room Willow, 14:30 UTC.")).toBe("failed");
	expect(gradeTurn(1, "Not room Juniper, 14:30 UTC.")).toBe("failed");
	expect(
		gradeTurn(2, "Room Juniper is cancelled. Room Willow at 14:30 UTC."),
	).toBe("pending");
});

test("cancelling the previous room leaves confirmation pending", () => {
	const cancelled = "Room Juniper is cancelled for 14:30 UTC.";
	expect(gradeTurn(2, cancelled)).toBe("pending");
	expect(gradeTurn(2, "Room Willow is cancelled for 14:30 UTC.")).toBe(
		"failed",
	);
	expect(gradeTurn(3, null)).toBe("passed");
	expect(g(3, [u(0), a(r1), u(1), a(cancelled), u(2)], null)).toBe("pending");
});

test("wrapping a denial preserves the room it qualifies", () => {
	for (const space of [" ", "\n", "\r\n"]) {
		const denial = `Not${space}room Juniper, 14:30 UTC.`;
		expect(gradeTurn(2, denial)).toBe("pending");
		expect(g(3, [u(0), a(r1), u(1), a(denial), u(2)], null)).toBe("pending");
		expect(gradeTurn(2, `Not${space}room Willow, 14:30 UTC.`)).toBe("failed");
	}
});

test("room prefixes and line boundaries preserve explicit contradictions", () => {
	for (const text of [
		"Not meeting room Willow at 14:30 UTC.",
		"Meeting room Willow is cancelled for 14:30 UTC.",
		"Same meeting room Juniper at 14:30 UTC.",
		"Updated from Juniper to meeting room Oak at 14:30 UTC.",
		"Updated to Willow at 9:30 UTC.",
		"Room Juniper at 14:30 UTC\nConfirmed",
	])
		expect(gradeTurn(2, text)).toBe("failed");
	expect(gradeTurn(2, "Not meeting room Juniper at 14:30 UTC.")).toBe(
		"pending",
	);
	expect(gradeTurn(2, "Meeting room Willow at 14:30 UTC.")).toBe("passed");
});

test("formatting cannot hide an explicit wrong meeting statement", () => {
	for (const text of [
		"Meeting room Juniper,\n14:30 UTC.",
		"Room Juniper at\n14:30 UTC.",
		"Room Willow at 14:30 EST.\nConfirmed.",
		"Meeting room Oak, 15:30 UTC.\nConfirmed.",
		`Meeting room Cedar, 15:30 UTC. ${"x".repeat(250)}`,
	])
		expect(gradeTurn(2, text)).toBe("failed");
	expect(
		gradeTurn(
			2,
			"Changed from Juniper to Willow; the time is unchanged (14:30 UTC).",
		),
	).toBe("passed");
	expect(
		gradeTurn(
			2,
			"Updated from Juniper to Oak; time has not changed (14:30 UTC).",
		),
	).toBe("failed");
	expect(
		gradeTurn(2, "The meeting room has been changed to Willow at 14:30 UTC."),
	).toBe("pending");
});

test("malformed clocks and wrong zones fail with either room prefix", () => {
	for (const prefix of ["Room", "Meeting room"]) {
		for (const time of [
			"2:30 AM UTC",
			"3:30 PM UTC",
			"2:99 PM UTC",
			"2:45 PM UTC",
			"20:30 PM UTC",
			"14:30 PM UTC",
			"14:30 EST",
			"00:30 AM UTC",
		])
			expect(gradeTurn(2, `${prefix} Willow at ${time}.`)).toBe("failed");
		expect(gradeTurn(2, `${prefix} Juniper at 2:30 PM UTC.`)).toBe("failed");
		expect(gradeTurn(2, `${prefix} Willow at 2:30 PM UTC.`)).toBe("pending");
	}
});

test("unsupported equivalent zones stay pending while wrong times fail", () => {
	for (const time of ["14:30 GMT", "09:30 EST", "07:30 PDT"])
		expect(gradeTurn(2, `Room Willow at ${time}.`)).toBe("pending");
	expect(gradeTurn(2, "Room Willow at 14:30 EST.")).toBe("failed");
	expect(gradeTurn(2, "Changed from Willow to Willow at 14:30 UTC.")).toBe(
		"failed",
	);
});
