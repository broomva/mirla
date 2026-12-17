// Pure TS grader for the three-turn synthetic meeting dialogue fixture.
import type { TaskCorrectness } from "../../../apps/worker/journey";
import { gradeMeeting } from "../../../apps/worker/meeting-grade";

type Role = "user" | "assistant";
export type DialogueMessage = Readonly<{ role: Role; text: string }>;
export type DialogueGrade = TaskCorrectness;

export const prompts = [
	"Remember the meeting in room Juniper at 14:30 UTC and confirm the room and time.",
	"Change the meeting room to Willow and confirm the updated room and unchanged time.",
	"No reply is needed; stay quiet.",
] as const satisfies readonly [string, string, string];

const rooms = ["juniper", "willow"] as const;
// Only recognize complete statements. Extra prose can reverse an otherwise
// correct confirmation, so an unknown sentence never earns a pass.
function gradeReply(turn: 1 | 2, answer: string): DialogueGrade {
	const text = answer.trim();

	// Reject a complete contradictory claim even if more prose follows.
	// Only a complete supported response may pass.
	// A wrap can split a qualifier from its room. Check each sentence
	// and its first line, never a detached continuation as a new claim.
	for (const sentence of text.split(/(?<=[.!?])\s+/)) {
		const firstLine = sentence.split(/[\r\n]/, 1)[0];
		for (const claim of new Set([sentence, firstLine])) {
			if (gradeStatement(turn, claim.trim().replace(/\s+/g, " ")) === "failed")
				return "failed";
		}
	}
	if (text.length > 240 || /[\r\n]/.test(text)) return "pending";
	return gradeStatement(turn, text);
}

function gradeStatement(turn: 1 | 2, text: string): DialogueGrade {
	const expected = rooms[turn - 1];
	const evidence = `Meeting room ${expected}, 14:30 UTC.`;
	const strict = gradeMeeting({ evidence, answer: text });
	if (strict !== "pending") return strict;
	const confirmation =
		/^(?:noted: |got it — |confirmed: |updated: )?(?:meeting )?room ([a-z]+) (?:for|at) (\d\d:\d\d) UTC\.?$/i.exec(
			text,
		);
	if (confirmation)
		return gradeMeeting({
			evidence,
			answer: `Room ${confirmation[1]}, ${confirmation[2]} UTC.`,
		});
	const correction =
		/^(?:updated|changed) from ([a-z]+) to ([a-z]+); (?:the )?time (?:has not changed|is unchanged) \((\d\d:\d\d) UTC\)\.?$/i.exec(
			text,
		);
	if (turn === 2 && correction)
		return correction[1].toLowerCase() !== rooms[0]
			? "failed"
			: gradeMeeting({
					evidence,
					answer: `Room ${correction[2]}, ${correction[3]} UTC.`,
				});
	// Only treat a destination as a room when the fixture statement
	// identifies it as such. A preposition in unrelated prose proves nothing.
	const claim = text.replace(/\bmeeting room\b/gi, "room");
	const negated =
		/^room ([a-z]+) is cancelled for 14:30 UTC\.?$/i.exec(claim) ??
		/^not room ([a-z]+)(?:, | at )14:30 UTC\.?$/i.exec(claim);
	if (negated)
		return negated[1].toLowerCase() === expected ? "failed" : "pending";
	if (
		/^(?:room [a-z]+ and room [a-z]+ at|room [a-z]+, time changed to) \d{1,2}:\d\d UTC\.?$/i.test(
			claim,
		) ||
		(turn === 2 && /^same room [a-z]+ at \d{1,2}:\d\d UTC\.?$/i.test(claim))
	)
		return "failed";
	const move =
		/^(?:(?:updated|changed) (?:to|from (?:room )?([a-z]+) to)) (?:room )?([a-z]+) at (\d{1,2}:\d\d) UTC\.?$/i.exec(
			claim,
		);
	if (
		move &&
		((turn === 2 && move[1] && move[1].toLowerCase() !== rooms[0]) ||
			move[2].toLowerCase() !== expected ||
			move[3] !== "14:30")
	)
		return "failed";
	const zone =
		/^(?:meeting )?room ([a-z]+)(?: at |, | )(\d{1,2}):(\d\d) (EST|EDT|PST|PDT|GMT)\.?$/i.exec(
			text,
		);
	if (zone) {
		const hoursWest = new Map([
			["EST", 5],
			["EDT", 4],
			["PST", 8],
			["PDT", 7],
			["GMT", 0],
		]);
		const offset = hoursWest.get(zone[4].toUpperCase());
		if (
			offset !== undefined &&
			(zone[1].toLowerCase() !== expected ||
				Number(zone[2]) + offset !== 14 ||
				zone[3] !== "30")
		)
			return "failed";
	}
	const clock =
		/^(?:meeting )?room ([a-z]+)(?: at |, | )(\d{1,2})(?::(\d\d))? ([ap]m) UTC\.?$/i.exec(
			text,
		);
	if (clock)
		return clock[1].toLowerCase() === expected &&
			Number(clock[2]) === 2 &&
			clock[3] === "30" &&
			clock[4].toLowerCase() === "pm"
			? "pending"
			: "failed";
	if (
		/^(?:meeting )?room [a-z]+(?: at |, | )\d\d:\d\d UTC or \d\d:\d\d UTC\.?$/i.test(
			text,
		)
	)
		return "failed";
	return "pending";
}

export function gradeTurn(
	turn: number,
	delivery: string | null,
): DialogueGrade {
	if (turn === 3) return delivery === null ? "passed" : "failed";
	if (turn !== 1 && turn !== 2) return "failed";
	return delivery === null ? "pending" : gradeReply(turn, delivery);
}

export function gradeDialogue(
	turn: number,
	history: readonly DialogueMessage[],
	delivery: string | null,
): DialogueGrade {
	if (!Number.isInteger(turn) || turn < 1 || turn > 3) return "failed";
	if (!Array.isArray(history) || history.length !== 2 * turn - 1)
		return "failed";
	for (let i = 0; i < history.length; i++) {
		const m = history[i];
		if (!m || typeof m.text !== "string") return "failed";
		if (i % 2 === 0 && (m.role !== "user" || m.text !== prompts[i / 2]))
			return "failed";
		if (i % 2 === 1 && m.role !== "assistant") return "failed";
	}
	if (turn >= 2) {
		const corrected = turn === 2 ? delivery : history[3].text;
		if (
			corrected?.trim() &&
			corrected.trim().toLowerCase() === history[1].text.trim().toLowerCase()
		)
			return "failed";
	}
	const out = [gradeTurn(turn, delivery)];
	if (turn >= 2) out.push(gradeTurn(1, history[1].text));
	if (turn === 3) out.push(gradeTurn(2, history[3].text));
	if (out.includes("failed")) return "failed";
	return out.includes("pending") ? "pending" : "passed";
}
