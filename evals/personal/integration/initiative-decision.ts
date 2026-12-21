import { validDecisionText } from "../../../apps/worker/owner-decision";
import type { Decide } from "./agent-outreach";

type Proposal = Awaited<ReturnType<Decide>>;

// Only a host adapter can construct this result. Parsed proposal fields
// cannot set the cost of the synthetic call.
export class MissingDecision {
	constructor(
		readonly reason: "malformed" | "unavailable",
		readonly actual: 0 | 1 | null = null,
	) {
		if (reason !== "malformed" && reason !== "unavailable")
			this.reason = "malformed";
		if (actual !== 0 && actual !== 1) this.actual = null;
		Object.freeze(this);
	}
}

// Accept the three public JSON shapes. Compare choices with the signed
// source separately at use, so a well-formed wrong answer remains observable.
export function decodeDecision(value: unknown): Proposal | MissingDecision {
	if (value instanceof MissingDecision)
		return new MissingDecision(value.reason, value.actual);
	if (value === undefined || value === null)
		return new MissingDecision("unavailable");
	const invalid = new MissingDecision("malformed", 1);
	if (
		typeof value !== "object" ||
		Object.getPrototypeOf(value) !== Object.prototype
	)
		return invalid;
	const keys = Reflect.ownKeys(value);
	for (const key of keys) {
		if (typeof key !== "string" || !["note", "ask", "notify"].includes(key))
			return invalid;
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (!field?.enumerable || !("value" in field)) return invalid;
	}
	if (!Object.hasOwn(value, "note")) return invalid;
	const { note, ask, notify } = value as Record<string, unknown>;
	if (keys.length === 1) {
		if (note === null) return { note: null };
		if (validDecisionText(note, 4096)) return { note };
		return invalid;
	}
	if (
		keys.length !== 3 ||
		note !== null ||
		notify !== true ||
		!Array.isArray(ask) ||
		ask.length < 2 ||
		ask.length > 8 ||
		Reflect.ownKeys(ask).length !== ask.length + 1
	)
		return invalid;
	const choices: string[] = [];
	for (let i = 0; i < ask.length; i++) {
		const field = Object.getOwnPropertyDescriptor(ask, i);
		if (!field?.enumerable || !("value" in field)) return invalid;
		const choice = field.value;
		if (!validDecisionText(choice, 128) || choices.includes(choice))
			return invalid;
		choices.push(choice);
	}
	return { note: null, ask: choices, notify: true };
}
