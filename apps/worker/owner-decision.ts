import type { TransactionSQL } from "bun";

export interface Snapshot {
	revision: string;
	resource: string;
	reason: string;
	body: string;
}

export interface Question {
	question: string;
	choices: string[];
}

// Trusted, local read. Pin the source facts and test their relevance in the
// caller's transaction. The adapter never receives the proposed choices.
export type OwnerDecision = (
	tx: TransactionSQL,
	snapshot: Snapshot,
) => Promise<Question | null>;

export function validDecisionText(
	value: unknown,
	limit: number,
): value is string {
	return (
		typeof value === "string" &&
		!!value &&
		Buffer.byteLength(value) <= limit &&
		value.trim() === value &&
		!value.includes("\0") &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}
function choices(value: unknown): value is string[] {
	if (!Array.isArray(value) || value.length < 2 || value.length > 8)
		return false;
	for (const option of value) if (!validDecisionText(option, 128)) return false;
	return new Set(value).size === value.length;
}

// A failed private write must not roll back the already verified token cost.
// Keep the source locks until the decision and journal commit together.
export async function storeDecision(
	tx: TransactionSQL,
	reader: OwnerDecision,
	snapshot: Snapshot,
	ask: unknown,
	batch: string,
	owner: string,
	authorized: (client: TransactionSQL) => Promise<boolean>,
	allowRequest?: (
		client: TransactionSQL,
		question: Question,
	) => Promise<boolean>,
) {
	if (!choices(ask)) return "withheld";
	const denied = Error("Owner decision withheld");
	try {
		await tx.savepoint(async (client) => {
			const current = structuredClone(await reader(client, { ...snapshot }));
			if (
				!current ||
				!validDecisionText(current.question, 1024) ||
				!choices(current.choices) ||
				current.choices.length !== ask.length ||
				!current.choices.every((choice) => ask.includes(choice)) ||
				!(await authorized(client)) ||
				(allowRequest && !(await allowRequest(client, current)))
			)
				throw denied;
			const [saved] =
				await client`insert into worker_owner_decision(batch,owner_id,revision,question,choices)
 values(${batch},${owner},${snapshot.revision},${current.question},${JSON.stringify(current.choices)}::text::jsonb)
 returning batch`;
			if (saved?.batch !== batch) throw Error("Missing owner decision");
			if (!(await authorized(client))) throw denied;
		});
		return "requested";
	} catch (error) {
		return error === denied ? "withheld" : "pending";
	}
}
