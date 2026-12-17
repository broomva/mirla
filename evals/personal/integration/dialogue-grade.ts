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
	if (text.length > 240 || /[\r\n]/.test(text)) return "pending";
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
	if (
		turn === 2 &&
		/^updated from Juniper to Willow; time has not changed \(14:30 UTC\)\.?$/i.test(
			text,
		)
	)
		return "passed";
	if (
		/\b(?:not|cancelled|changed to|same room|or|EST|EDT|PST|PDT|GMT)\b/i.test(
			text,
		)
	)
		return "failed";
	if (
		[...text.matchAll(/\b(?:room|to) (\w+)/gi)].some(
			(m) => m[1].toLowerCase() !== expected,
		)
	)
		return "failed";
	if (
		/\b\d{1,2}(?::\d\d)? [ap]m\b/i.test(text) &&
		!/\b2:30 PM UTC\b/i.test(text)
	)
		return "failed";
	return "pending";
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
	const step = (t: 1 | 2, d: string | null): DialogueGrade =>
		d === null ? "pending" : gradeReply(t, d);
	const out: DialogueGrade[] = turn >= 2 ? [step(1, history[1].text)] : [];
	if (turn === 3) {
		out.push(step(2, history[3].text));
		out.push(delivery === null ? "passed" : "failed");
	} else {
		out.push(step(turn as 1 | 2, delivery));
	}
	if (out.includes("failed")) return "failed";
	return out.includes("pending") ? "pending" : "passed";
}
