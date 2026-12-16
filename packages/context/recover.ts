import { type Billing, isResource, type Receipt } from "../billing";
import { type Goals, validateAssignment } from "../commitments/goals";
import type { Execution } from "../identity";
import type { Context } from "../runtime";

type Claim = NonNullable<Awaited<ReturnType<Goals["claim"]>>>;

function units(value: number, message = "Invalid resource balance") {
	if (!Number.isSafeInteger(value) || value < 0) throw Error(message);
	return value;
}
function text(value: unknown) {
	return typeof value === "string" && value.trim().length > 0;
}

export function strings(value: unknown) {
	if (!Array.isArray(value)) return false;
	for (const item of value) if (!text(item)) return false;
	return true;
}

function validateProfile(
	profile: Pick<Context, "capabilities" | "effort" | "level">,
	assignment: Context["assignment"],
) {
	if (
		!assignment ||
		!strings(profile?.capabilities) ||
		!strings(profile.effort) ||
		!text(profile.level) ||
		!profile.effort.includes(profile.level)
	)
		throw Error("Invalid context profile");
	validateAssignment(assignment);
}

export function validateLive(live: Context) {
	validateProfile(live, live.assignment);
	if (
		!live.capabilities.every((name) =>
			live.assignment.capabilities.includes(name),
		) ||
		![
			live.events,
			live.artifacts,
			live.evidence,
			live.questions,
			live.recent,
		].every(strings)
	)
		throw Error("Invalid context references");
	const {
		resource,
		remaining,
		spent,
		held,
		unknown,
		elapsedMs,
		leaseMs,
		deadlineMs,
		mandateMs,
	} = live;
	if (
		!Number.isFinite(elapsedMs) ||
		elapsedMs < 0 ||
		![leaseMs, deadlineMs, mandateMs].every(
			(ms) => Number.isFinite(ms) && ms > 0,
		)
	)
		throw Error("Expired context");
	for (const value of [remaining, spent, held, unknown]) units(value);
	if (!isResource(resource) || unknown > held)
		throw Error("Invalid resource balance");
}

// Match the billing_usage view before treating any hold as known or pending.
function validateReceipt(r: Receipt) {
	const quantity = (value: number) => units(value, "Invalid billing receipt");
	const maximum = quantity(r.maximum);
	if (!maximum || (r.state === "settled") !== (r.spent !== null))
		throw Error("Invalid billing receipt");
	let expectedHeld: number;
	switch (r.state) {
		case "pool":
			expectedHeld = maximum - quantity(r.allocated);
			break;
		case "reserved":
		case "started":
		case "pending":
			expectedHeld = maximum;
			break;
		case "closed":
		case "cancelled":
		case "settled":
			expectedHeld = 0;
			break;
		default:
			throw Error("Invalid billing receipt");
	}
	if (
		quantity(r.held) !== expectedHeld ||
		(r.spent !== null && quantity(r.spent) > maximum)
	)
		throw Error("Invalid billing receipt");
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
	validateProfile(profile, c.assignment);
	if (
		!strings(c.events) ||
		!text(c.lease?.task) ||
		!text(c.lease.fence) ||
		!Number.isSafeInteger(c.lease.revision) ||
		c.lease.revision < 1
	)
		throw Error("Invalid context references");
	if (!isResource(c.resource)) throw Error("Invalid resource balance");
	const started = Date.now();
	for (const end of [c.deadline, c.leaseEndsAt, c.mandateExpiresAt])
		if (!(end instanceof Date && end.getTime() > started))
			throw Error("Expired context");
	const checkpoint = c.checkpoint;
	if (
		checkpoint !== null &&
		(!text(checkpoint?.progress) ||
			!strings(checkpoint.artifacts) ||
			!strings(checkpoint.evidence) ||
			!strings(checkpoint.questions))
	)
		throw Error("Invalid checkpoint");
	const artifacts = [];
	for (const ref of c.checkpoint?.artifacts ?? []) {
		if ((await verify(ref)) !== true)
			throw Error("Artifact verification required");
		artifacts.push(ref);
	}
	const { balances, receipts } = await billing.inspect(e);
	if (!Array.isArray(balances)) throw Error("Invalid resource balance");
	// Iteration visits sparse slots before resource filtering can hide them.
	for (const balance of balances)
		if (!isResource(balance?.resource)) throw Error("Invalid resource balance");
	if (!Array.isArray(receipts)) throw Error("Invalid billing receipt");
	for (const receipt of receipts)
		if (!isResource(receipt?.resource)) throw Error("Invalid billing receipt");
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
	for (const receipt of usage) validateReceipt(receipt);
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
		spent: usage.reduce((n, r) => n + (r.spent ?? 0), 0),
		held: usage.reduce((n, r) => n + r.held, 0),
		unknown: usage.reduce(
			(n, r) => n + (r.state === "pending" ? r.held : 0),
			0,
		),
	};
	validateLive(context);
	return context;
}
