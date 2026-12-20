import type { Runtime } from "../../../packages/runtime";

// The host supplies only the current assignment. Check the claimed time
// by adding the requested lead, including a previous-day departure.
export function fitsDeparture(outcome: string, answer: string) {
	const facts =
		/^Train at ([01]\d|2[0-3]):([0-5]\d)\. When should I leave to arrive ([1-9]\d{0,2}) minutes early\? Reply Leave at HH:MM$/.exec(
			outcome,
		);
	const claim = /^Leave at ([01]\d|2[0-3]):([0-5]\d)$/.exec(answer);
	if (!facts || !claim) return false;
	const minutes = Number(claim[1]) * 60 + Number(claim[2]);
	return (
		(minutes + Number(facts[3])) % 1440 ===
		Number(facts[1]) * 60 + Number(facts[2])
	);
}

export function timePolicy(
	base: Runtime["policy"],
	exhausted: () => Promise<boolean>,
	denied: (text: string) => Promise<void>,
): Runtime["policy"] {
	return async (proposal, context, signal) => {
		const permission = await base(proposal, context, signal);
		if (permission === "deny") return permission;
		if (proposal.kind === "model" && (await exhausted())) return "deny";
		if (
			proposal.kind === "answer" &&
			!fitsDeparture(context.assignment.outcome, proposal.text)
		) {
			await denied(proposal.text);
			return "deny";
		}
		return permission;
	};
}
