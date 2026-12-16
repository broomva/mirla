import type { Billing } from "../billing";
import type { Goals } from "../commitments/goals";
import type { Execution } from "../identity";
import type { Context } from "../runtime";

type Claim = NonNullable<Awaited<ReturnType<Goals["claim"]>>>;

function units(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw Error("Invalid resource balance");
	return value;
}
export function validateBudget({ remaining, spent, held, unknown }: Context) {
	for (const value of [remaining, spent, held, unknown]) units(value);
	if (unknown > held) throw Error("Invalid resource balance");
}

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
		if ((await verify(ref)) !== true)
			throw Error("Artifact verification required");
		artifacts.push(ref);
	}
	const { balances, receipts } = await billing.inspect(e);
	const limits = balances.filter((b) => b.resource === c.resource);
	if (
		limits.length !== 2 ||
		!limits.some((b) => b.kind === "person") ||
		!limits.some((b) => b.kind === "workspace")
	)
		throw Error("Invalid resource balance");
	const remaining = Math.min(
		units(await goals.available(e, c.lease)),
		...limits.map((b) => units(b.available)),
	);
	const now = Date.now();
	const usage = receipts.filter((r) => r.resource === c.resource);
	const context = {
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
		spent: usage.reduce(
			(n, r) =>
				n +
				(r.spent === null && r.state !== "settled"
					? 0
					: units(r.spent as number)),
			0,
		),
		held: usage.reduce((n, r) => n + units(r.held), 0),
		unknown: usage.reduce(
			(n, r) => n + (r.state === "pending" ? r.held : 0),
			0,
		),
	};
	validateBudget(context);
	return context;
}
