import type { Billing } from "../billing";
import type { Goals } from "../commitments/goals";
import type { Execution } from "../identity";
import type { Context } from "../runtime";

type Claim = NonNullable<Awaited<ReturnType<Goals["claim"]>>>;

// Rebuild the portable part of a runtime input after provider loss. The new
// adapter supplies compatible effort levels and callable capabilities.
export async function recoverContext(
	goals: Pick<Goals, "available">,
	billing: Pick<Billing, "inspect">,
	execution: Execution,
	claim: Claim,
	adapter: Pick<Context, "capabilities" | "level" | "effort">,
	verify: (revision: string) => Promise<boolean>,
): Promise<Context> {
	const [e, c, profile] = structuredClone([execution, claim, adapter] as const);
	const artifacts = [];
	for (const ref of c.checkpoint?.artifacts ?? []) {
		if (!(await verify(ref))) throw Error("Artifact verification required");
		artifacts.push(ref);
	}
	const { balances, receipts } = await billing.inspect(e);
	const remaining = Math.min(
		await goals.available(e, c.lease),
		...balances
			.filter((b) => b.resource === c.resource)
			.map((b) => b.available),
	);
	const now = Date.now();
	const usage = receipts.filter((r) => r.resource === c.resource);
	return {
		assignment: c.assignment,
		revision: c.lease.revision,
		events: c.events,
		evidence: c.checkpoint?.evidence ?? [],
		artifacts,
		questions: c.checkpoint?.questions ?? [],
		recent: [],
		capabilities: c.assignment.capabilities.filter((name) =>
			profile.capabilities.includes(name),
		),
		level: profile.level,
		effort: profile.effort,
		elapsedMs: 0,
		deadlineMs: c.deadline.getTime() - now,
		leaseMs: c.leaseEndsAt.getTime() - now,
		mandateMs: c.mandateExpiresAt.getTime() - now,
		resource: c.resource,
		remaining,
		spent: usage.reduce((n, r) => n + (r.spent ?? 0), 0),
		held: usage.reduce((n, r) => n + r.held, 0),
		unknown: usage.reduce(
			(n, r) => n + (r.state === "pending" ? r.held : 0),
			0,
		),
	};
}
