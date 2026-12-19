import type { Context, Decision } from "../../packages/runtime";
import type { Host } from "../worker";

type Local = ReturnType<Host["start"]>;

// Replace an opaque receipt only in the current inference. Keep the original
// checkpoint and policy inputs free of the approved projection.
export function withProjection(
	local: Local,
	{
		marker,
		journal,
		read,
		unavailable,
		changed,
		redact,
	}: {
		journal?(decision: Decision, marker: string): Decision;
		marker(value: string): string | undefined;
		read(id: string, c: Context, signal: AbortSignal): Promise<string | null>;
		unavailable: string;
		changed: string;
		redact?(item: string): string;
	},
): Local {
	// A model adapter guards immediately before contact. Fail its first guard
	// through the runtime policy so a withdrawn projection releases the hold.
	// Only a fresh decision made without a projection can establish independence.
	// A recovered proposal has no such in-memory proof.
	let latest: { id: string; value: string | null } | undefined;
	let presenting = false;
	return {
		...local,
		async policy(proposal, c, s) {
			if (proposal.kind === "answer") return "deny";
			const verdict = await local.policy(proposal, c, s);
			if (verdict === "deny") return verdict;
			// Approval checkpoints this proposal. Require the same evidence as execution.
			// Recovered calls must reopen the exact linked operation and revision.
			if (proposal.kind !== "model" || presenting) {
				const id = c.evidence.map(marker).reverse().find(Boolean);
				if (id) {
					const prior = latest?.id === id ? latest.value : undefined;
					if (prior === null) return verdict;
					const current = await read(id, c, s);
					if (!current || (prior !== undefined && prior !== current))
						return "deny";
				}
			}
			return verdict;
		},
		model: {
			profile: local.model.profile,
			levels: local.model.levels,
			async *stream(c, d) {
				const id = c.evidence.map(marker).reverse().find(Boolean);
				if (!id) return yield* local.model.stream(c, d);
				const value = await read(id, c, d.signal);
				const evidence = c.evidence.map((item) =>
					marker(item) === id
						? (value ?? unavailable)
						: (redact?.(item) ?? item),
				);
				latest = { id, value };
				presenting = true;
				try {
					const result = yield* local.model.stream({ ...c, evidence }, d);
					if (value && (await read(id, c, d.signal)) !== value)
						return {
							actual: result.actual,
							decision: {
								kind: "yield",
								question: changed,
							},
						};
					if (value && journal)
						return {
							actual: result.actual,
							decision: journal(result.decision, id),
						};
					return result;
				} finally {
					presenting = false;
				}
			},
		},
	};
}
