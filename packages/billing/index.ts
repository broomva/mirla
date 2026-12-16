import type { SQL, TransactionSQL } from "bun";

export interface Principal {
	personId: string;
	workspaceId: string;
	goalId: string;
	grantRevision: string;
}

const resources = [
	"tokens",
	"providerMicros",
	"toolCalls",
	"runtimeMs",
	"storageBytes",
	"externalMicros",
] as const;
export type Resource = (typeof resources)[number];
export function isResource(value: unknown): value is Resource {
	return resources.some((resource) => resource === value);
}
export type Kind = "person" | "workspace";
export interface Reservation {
	operationId: string;
	resource: Resource;
	maximum: number;
	parentId?: string;
	pool?: boolean;
}

export interface Receipt extends Principal {
	operationId: string;
	resource: Resource;
	maximum: number;
	parentId: string | null;
	state:
		| "pool"
		| "closed"
		| "reserved"
		| "started"
		| "pending"
		| "settled"
		| "cancelled";
	spent: number | null;
	held: number;
	allocated: number;
	released: number;
	invalid: boolean;
}

export interface Balance {
	kind: Kind;
	resource: Resource;
	ceiling: number;
	reserved: number;
	spent: number;
	available: number;
}

function identifier(value: string) {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		Buffer.byteLength(value, "utf8") > 768 ||
		/[\uD800-\uDFFF]/u.test(value) ||
		value.includes("\0")
	)
		throw new Error("Invalid billing identifier");
	return value;
}

function units(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function account(tx: TransactionSQL, kind: Kind, id: string) {
	await tx`INSERT INTO billing_accounts VALUES (${kind},${id}) ON CONFLICT DO NOTHING`;
	await tx`SELECT 1 FROM billing_accounts WHERE kind=${kind} AND owner_id=${id} FOR UPDATE`;
}

async function status(tx: TransactionSQL, p: Principal) {
	const [result] = await tx`
		SELECT EXISTS (
		  SELECT FROM billing_cancellations
		  WHERE person_id = ${p.personId} AND workspace_id = ${p.workspaceId}
		    AND goal_id = ${p.goalId}
		) AS cancelled, EXISTS (
		  SELECT FROM billing_receipts
		  WHERE invalid AND (person_id = ${p.personId} OR workspace_id = ${p.workspaceId})
		) AS blocked
	`;
	return result as { cancelled: boolean; blocked: boolean };
}

async function balances(tx: TransactionSQL, p: Principal): Promise<Balance[]> {
	return tx`
		SELECT kind, resource, ceiling, reserved, spent, available
		FROM billing_balances
		WHERE (kind = 'person' AND owner_id = ${p.personId})
		   OR (kind = 'workspace' AND owner_id = ${p.workspaceId})
		ORDER BY resource, kind
	`;
}

async function receipts(
	tx: TransactionSQL,
	p: Principal,
	id: string | null,
): Promise<Receipt[]> {
	return tx`
		SELECT operation_id AS "operationId", person_id AS "personId",
		       workspace_id AS "workspaceId", goal_id AS "goalId",
		       grant_revision AS "grantRevision", parent_id AS "parentId",
		       resource, state, invalid, maximum::float8 AS maximum,
		       spent::float8 AS spent, held::float8 AS held,
		       allocated::float8 AS allocated, released::float8 AS released
		FROM billing_usage
		WHERE person_id = ${p.personId} AND workspace_id = ${p.workspaceId}
		  AND goal_id = ${p.goalId} AND (${id}::text IS NULL OR operation_id = ${id})
		ORDER BY operation_id
	`;
}

async function lookup(tx: TransactionSQL, p: Principal, id: string) {
	const [row] = await receipts(tx, p, identifier(id));
	if (row && row.grantRevision !== p.grantRevision)
		throw new Error("Grant mismatch");
	return row;
}

async function allow(tx: TransactionSQL, p: Principal) {
	const flags = await status(tx, p);
	if (flags.cancelled) throw new Error("Goal cancelled");
	if (flags.blocked) throw new Error("Usage requires reconciliation");
}

export class Billing {
	constructor(private readonly db: SQL) {}

	// Lock in a fixed order. READ COMMITTED gives the next statement a fresh
	// snapshot after waiting for a competing reservation or settlement.
	private run<T>(
		principal: Principal,
		fn: (tx: TransactionSQL, p: Principal) => Promise<T>,
	) {
		const p = {
			personId: identifier(principal.personId),
			workspaceId: identifier(principal.workspaceId),
			goalId: identifier(principal.goalId),
			grantRevision: identifier(principal.grantRevision),
		};
		return this.db.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
			await account(tx, "person", p.personId);
			await account(tx, "workspace", p.workspaceId);
			return fn(tx, p);
		});
	}

	async setLimit(kind: Kind, id: string, resource: Resource, ceiling: number) {
		identifier(id);
		if (!units(ceiling) || !isResource(resource))
			throw new Error("Invalid limit");
		await this.db.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
			await account(tx, kind, id);
			const [current] = await tx`
					SELECT spent, reserved FROM billing_balances
					WHERE kind = ${kind} AND owner_id = ${id} AND resource = ${resource}
				`;
			if (current && current.spent + current.reserved > ceiling)
				throw new Error("Limit below commitments");
			await tx`
				INSERT INTO billing_limits VALUES (${kind}, ${id}, ${resource}, ${ceiling})
				ON CONFLICT (kind, owner_id, resource) DO UPDATE SET ceiling = excluded.ceiling
			`;
		});
	}

	// Trusted administrator only. Share the person lock with every dispatch.
	async setAgentLimit(
		personId: string,
		agentId: string,
		resource: Resource,
		ceiling: number,
	) {
		if (!units(ceiling) || !isResource(resource)) throw Error("Invalid limit");
		await this.db.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
			await account(tx, "person", identifier(personId));
			const [row] = await tx`insert into agent_limit(agent_id,resource,ceiling)
 select agent_id,${resource},${ceiling} from agent_identity where person_id=${personId} and agent_id=${agentId}
 on conflict(agent_id,resource) do update set ceiling=excluded.ceiling returning agent_id`;
			if (!row) throw Error("Unknown agent");
			const [balance] =
				await tx`select available from agent_balance where agent_id=${agentId} and resource=${resource}`;
			if (balance.available < 0) throw Error("Limit below commitments");
		});
	}
	async reserve(
		principal: Principal,
		{ operationId, resource, maximum, parentId, pool = false }: Reservation,
	) {
		identifier(operationId);
		if (parentId !== undefined) identifier(parentId);
		if (
			!units(maximum) ||
			maximum === 0 ||
			!isResource(resource) ||
			typeof pool !== "boolean" ||
			(pool && parentId)
		)
			throw new Error("Invalid reservation");
		return this.run(principal, async (tx, p) => {
			const prior = await lookup(tx, p, operationId);
			if (prior) {
				if (
					prior.resource !== resource ||
					prior.maximum !== maximum ||
					prior.parentId !== (parentId ?? null) ||
					pool !== (prior.state === "pool" || prior.state === "closed")
				)
					throw new Error("Operation conflict");
				return prior;
			}
			await allow(tx, p);
			if (parentId) {
				const parent = await lookup(tx, p, parentId);
				if (
					parent?.state !== "pool" ||
					parent.resource !== resource ||
					parent.held < maximum
				)
					throw new Error("Parent share unavailable");
			} else {
				const limits = (await balances(tx, p)).filter(
					(b) => b.resource === resource,
				);
				if (limits.length !== 2 || limits.some((b) => b.available < maximum))
					throw new Error("Budget unavailable");
			}
			await tx`
				INSERT INTO billing_receipts (
				  operation_id, person_id, workspace_id, goal_id, grant_revision,
				  resource, maximum, parent_id, state
				) VALUES (
				  ${operationId}, ${p.personId}, ${p.workspaceId}, ${p.goalId}, ${p.grantRevision},
				  ${resource}, ${maximum}, ${parentId ?? null}, ${pool ? "pool" : "reserved"}
				)
			`;
			return lookup(tx, p, operationId);
		});
	}

	// Only a fresh transition authorizes dispatch. Lost acknowledgements
	// require checking the destination before settling the held maximum.
	async start(principal: Principal, id: string) {
		return this.run(principal, async (tx, p) => {
			await allow(tx, p);
			if ((await lookup(tx, p, id))?.state !== "reserved") return false;
			await tx`UPDATE billing_receipts SET state='started' WHERE operation_id=${id}`;
			return true;
		});
	}

	async closePool(principal: Principal, id: string) {
		return this.run(principal, async (tx, p) => {
			const row = await lookup(tx, p, id);
			if (row?.state === "closed") return;
			if (row?.state !== "pool") throw new Error("Unknown pool");
			await tx`UPDATE billing_receipts SET state='closed' WHERE operation_id=${id}`;
		});
	}

	async cancel(principal: Principal) {
		await this.run(principal, async (tx, p) => {
			await tx`
				INSERT INTO billing_cancellations VALUES (${p.personId}, ${p.workspaceId}, ${p.goalId})
				ON CONFLICT DO NOTHING
			`;
			await tx`
				UPDATE billing_receipts SET state = CASE state
				  WHEN 'pool' THEN 'closed'
				  WHEN 'started' THEN 'pending'
				  ELSE 'cancelled' END
				WHERE person_id = ${p.personId} AND workspace_id = ${p.workspaceId}
				  AND goal_id = ${p.goalId} AND state IN ('pool', 'reserved', 'started')
			`;
		});
	}

	settle(p: Principal, id: string, usage: unknown) {
		return this.record(p, id, usage, false);
	}
	reconcile(p: Principal, id: string, usage: unknown) {
		return this.record(p, id, usage, true);
	}

	private async record(
		principal: Principal,
		id: string,
		usage: unknown,
		reconcile: boolean,
	) {
		const report =
			usage &&
			typeof usage === "object" &&
			!Array.isArray(usage) &&
			Object.hasOwn(usage, "resource") &&
			Object.hasOwn(usage, "actual") &&
			Object.keys(usage).length === 2
				? (usage as { resource: unknown; actual: unknown })
				: null;
		const resource = report?.resource;
		const actual = report?.actual;
		const result = await this.run(principal, async (tx, p) => {
			const row = await lookup(tx, p, id);
			if (!row || !["started", "pending", "settled"].includes(row.state))
				throw new Error("No dispatched reservation");
			const unknown = actual === null && !reconcile;
			if (
				resource !== row.resource ||
				(!unknown && (!units(actual) || actual > row.maximum)) ||
				(row.state === "settled" && !unknown && actual !== row.spent)
			) {
				// Commit the freeze before reporting the failure to the caller.
				await tx`UPDATE billing_receipts SET invalid=true WHERE operation_id=${id}`;
				return null;
			}
			if (row.invalid && !reconcile) return null;
			if (row.state === "settled" && !row.invalid) return row;
			if (row.state === "pending" && !reconcile) {
				if (unknown) return row;
				throw new Error("Pending charge requires reconciliation");
			}
			await tx`
				UPDATE billing_receipts
				SET state = ${unknown ? "pending" : "settled"},
				    spent = ${actual as number | null}, invalid = false
				WHERE operation_id = ${id}
			`;
			return lookup(tx, p, id);
		});
		if (!result) throw new Error("Usage requires reconciliation");
		return result;
	}

	async inspect(principal: Principal) {
		return this.run(principal, async (tx, p) => ({
			...(await status(tx, p)),
			balances: await balances(tx, p),
			receipts: await receipts(tx, p, null),
		}));
	}
}
