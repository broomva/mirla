import type { SQL } from "bun";
import type { Context, Turn } from "../../packages/runtime";
import type { Host } from "../worker";
import {
	type AgentRecords,
	parseRecordMarker,
	recordMarker,
	recordRead,
} from "../worker/record-read";
import { withProjection } from "./projection";

export type { AgentRecords };

const discover = "records.discover";
const open = "records.open";
const unavailable = "No verified shared finding";
export function recordEvidence(item: string) {
	return item.startsWith('{"recordGrant":') ? item : undefined;
}
function handle(input: string) {
	return /^[ \t\r\n]*\{[ \t\r\n]*"discovery"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9-]{36})"[ \t\r\n]*\}[ \t\r\n]*$/.exec(
		input,
	)?.[1];
}

export function withRecords(
	db: SQL,
	turn: Turn,
	scope: AgentRecords | undefined,
	local: ReturnType<Host["start"]>,
	hostPolicy: ReturnType<Host["start"]>["policy"],
) {
	const tools = new Map(local.tools);
	if (scope)
		for (const name of [discover, open]) {
			tools.set(name, () => ({
				maximum: 1,
				async run(input, d) {
					await d.guard(turn.execution);
					const gap = { actual: 0, evidence: unavailable };
					const discovery =
						name === open
							? handle(input)
							: /^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(input)
								? d.id
								: undefined;
					if (!discovery) return gap;
					const ref = { discovery, opened: name === open ? d.id : undefined };
					const evidence = await db.begin((tx) =>
						recordRead(tx, turn, scope, ref, true),
					);
					return evidence ? { actual: ref.opened ? 1 : 0, evidence } : gap;
				},
			}));
		}
	// Read authorization comes from the host. The stacked peer guard still
	// checks dependent proposals, but a peer gap cannot revoke direct access.
	async function permitted(
		name: string,
		input: string,
		c: Context,
		s: AbortSignal,
	) {
		return (
			c.capabilities.includes(name) &&
			(await hostPolicy(
				{ kind: "call", name, input },
				structuredClone(c),
				s,
			)) === "allow"
		);
	}
	return withProjection(
		{
			...local,
			tools,
			async policy(p, c, s) {
				const verdict = await local.policy(p, c, s);
				if (verdict === "deny" || p.kind !== "call" || p.name !== open)
					return verdict;
				const discovery = handle(p.input);
				if (
					!scope ||
					!discovery ||
					!c.evidence.includes(recordMarker({ discovery }, scope.revision)) ||
					!(await permitted(discover, "{}", c, s)) ||
					!(await db.begin((tx) =>
						recordRead(tx, turn, scope, { discovery }, false),
					))
				)
					return "deny";
				return verdict;
			},
		},
		{
			marker: recordEvidence,
			// Model decisions are journaled before policy runs, including denied replies.
			// After exposure, rebuild only choices with no free-form data channel.
			journal(decision, marker) {
				if (decision.kind === "answer")
					return { kind: "answer", text: "Delivery disabled" };
				if (decision.kind === "call") {
					const { name, input } = decision;
					if (name === open) {
						const discovery = parseRecordMarker(marker)?.ref.discovery;
						return {
							kind: "call",
							name: open,
							input:
								discovery && handle(input) === discovery
									? JSON.stringify({ discovery })
									: "{}",
						};
					}
					if (
						tools.has(name) &&
						/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(input)
					)
						return { kind: "call", name, input: "{}" };
				}
				if (
					decision.kind === "effort" &&
					local.model.levels.has(decision.level)
				)
					return { kind: "effort", level: decision.level };
				return { kind: "yield", question: "Await further evidence" };
			},
			unavailable,
			changed: "Shared finding unavailable",
			redact: (item) =>
				recordEvidence(item) ? "Earlier shared finding" : item,
			async read(item, c, s) {
				const parsed = parseRecordMarker(item);
				if (!scope || !parsed || parsed.revision !== scope.revision)
					return null;
				const { ref } = parsed;
				if (!(await permitted(discover, "{}", c, s))) return null;
				if (
					ref.opened &&
					!(await permitted(
						open,
						JSON.stringify({ discovery: ref.discovery }),
						c,
						s,
					))
				)
					return null;
				s.throwIfAborted();
				const value = await db.begin((tx) =>
					recordRead(tx, turn, scope, ref, false),
				);
				s.throwIfAborted();
				return value;
			},
		},
	);
}
