import { isDeepStrictEqual } from "node:util";
import type { SQL } from "bun";
import type { Context, Decision, Turn } from "../../packages/runtime";
import type { Host } from "../worker";
import {
	type AgentRecords,
	parseRecordMarker,
	recordMarker,
	recordRead,
} from "../worker/record-read";
import { withProjection } from "./projection";
import { questionEvidence } from "./question";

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

// Model decisions are journaled before policy runs, including denied replies.
// After exposure, rebuild only choices with no free-form data channel.
function boundedDecision(
	local: ReturnType<Host["start"]>,
	decision: Decision,
	discovery?: string,
): Decision {
	if (decision.kind === "answer")
		return { kind: "answer", text: "Delivery disabled" };
	if (decision.kind === "call") {
		const { name, input } = decision;
		if (name === open) {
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
			local.tools.has(name) &&
			/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(input)
		)
			return { kind: "call", name, input: "{}" };
	}
	if (decision.kind === "effort" && local.model.levels.has(decision.level))
		return { kind: "effort", level: decision.level };
	if (
		decision.kind === "yield" &&
		(decision.question === "Shared finding unavailable" ||
			decision.question === "Peer confirmation unavailable")
	)
		return { kind: "yield", question: decision.question };
	return { kind: "yield", question: "Await evidence" };
}

// Apply once outside both adapters, using the original unprojected context.
// A model may retain earlier text even when a later read is unavailable.
export function withFindingJournal(
	checkpoint: readonly string[],
	local: ReturnType<Host["start"]>,
): ReturnType<Host["start"]> {
	return {
		...local,
		async lookup(id, signal) {
			const proof = await local.lookup(id, signal);
			const marker = checkpoint.find(recordEvidence);
			if (!proof || (!marker && !checkpoint.some(questionEvidence)))
				return proof;
			// A replacement may only reconcile a decision already safe to journal.
			// Never rewrite an unverified adapter receipt to manufacture settlement.
			const { result } = proof;
			if ("failure" in result) return null;
			if ("decision" in result) {
				const discovery = marker
					? parseRecordMarker(marker)?.ref.discovery
					: undefined;
				if (
					!isDeepStrictEqual(result, {
						decision: boundedDecision(local, result.decision, discovery),
					})
				)
					return null;
			}
			return proof;
		},
		model: {
			profile: local.model.profile,
			levels: local.model.levels,
			async *stream(c, d) {
				const marker = c.evidence.find(recordEvidence);
				if (!marker && !c.evidence.some(questionEvidence))
					return yield* local.model.stream(c, d);
				const discovery = marker
					? parseRecordMarker(marker)?.ref.discovery
					: undefined;
				const { actual, decision } = yield* local.model.stream(c, d);
				return {
					actual,
					decision: boundedDecision(local, decision, discovery),
				};
			},
		},
	};
}
