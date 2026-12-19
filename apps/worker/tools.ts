import type { SQL, TransactionSQL } from "bun";
import { RosterDenied } from "../../packages/agents";
import { coordinate, operations } from "../../packages/agents/handoffs";
import {
	Events,
	InvalidCommitment,
	type Weekly,
} from "../../packages/commitments/events";
import type { Lease } from "../../packages/commitments/goals";
import {
	DelegationDenied,
	pinTask,
} from "../../packages/commitments/goals/agents";
import { pin } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";
import type { EveTool, Runtime } from "../../packages/runtime";
import { parseRecordMarker, settledRecord } from "./record-read";

// Events and Goals open their own transactions. Keep their locks until the
// enclosing admission or receipt commits. The caller holds the goal lock.
export function joined(tx: TransactionSQL) {
	type Work = (client: TransactionSQL) => Promise<unknown>;
	return {
		async begin(first: Work | string, second?: Work) {
			if (typeof first === "function") return tx.savepoint(first);
			if (
				!second ||
				(first !== "ISOLATION LEVEL READ COMMITTED" &&
					first !== "ISOLATION LEVEL REPEATABLE READ")
			)
				throw Error("Unsupported transaction");
			const [level] = await tx`show transaction_isolation`;
			if (
				first !== `ISOLATION LEVEL ${level.transaction_isolation.toUpperCase()}`
			)
				throw Error("Incorrect transaction isolation");
			return tx.savepoint(second);
		},
	} as unknown as SQL;
}

const kinds = {
	watch_resource: "watch",
	schedule_followup: "once",
	create_routine: "weekly",
} as const;
type Kind = (typeof kinds)[keyof typeof kinds];
function instant(at: string) {
	if (
		typeof at !== "string" ||
		!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
			at,
		)
	)
		throw new InvalidCommitment("Expected instant");
	const instant = new Date(at);
	const day = at.slice(0, 10);
	if (
		!Number.isFinite(instant.getTime()) ||
		new Date(day).toISOString().slice(0, 10) !== day
	)
		throw new InvalidCommitment("Invalid calendar date");
	return instant;
}
function routine(w: Weekly) {
	if (!w) throw new InvalidCommitment("Missing routine");
	return { zone: w.zone, isoDay: w.isoDay, time: w.time };
}
function parse(input: string) {
	try {
		return JSON.parse(input);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new InvalidCommitment("Malformed JSON");
	}
}
async function apply(
	events: Events,
	scope: Execution,
	revision: number,
	kind: Kind,
	input: string,
) {
	const p = parse(input);
	if (!p || typeof p !== "object")
		throw new InvalidCommitment("Missing action");
	if (p.action === "create") {
		const common = {
			revision,
			reason: p.reason,
			key: p.key,
			expiresAt: instant(p.expiresAt),
		};
		const id = await events.book(
			scope,
			kind === "watch"
				? {
						...common,
						kind,
						resource: p.resource,
						cursor: p.cursor,
						at: p.at === null ? null : instant(p.at),
					}
				: kind === "once"
					? { ...common, kind, at: instant(p.at) }
					: { ...common, kind, weekly: routine(p.weekly) },
		);
		return { id };
	}
	const records = (await events.list(scope)).filter((s) => s.kind === kind);
	if (p.action === "inspect") return records;
	if (!records.some((s) => s.id === p.id))
		throw new InvalidCommitment("Unknown commitment");
	const edit =
		p.action === "edit"
			? kind === "weekly"
				? routine(p.weekly)
				: instant(p.at)
			: p.action;
	if (
		p.action !== "edit" &&
		edit !== "pause" &&
		edit !== "cancel" &&
		edit !== "resume"
	)
		throw new InvalidCommitment("Unknown action");
	await events.edit(scope, p.id, edit);
	return { id: p.id, action: p.action };
}

export function withCommitments(
	runtime: Runtime,
	db: SQL,
	direct: Execution,
	source: Execution | null,
	lease: Lease,
	clock: () => Date,
	grantCutoff: (limit: number) => number,
	targets?: readonly Execution[],
	branch = false,
): Runtime {
	const tools = new Map(runtime.tools);
	const entries: [string, Kind | null][] = branch ? [] : Object.entries(kinds);
	if (targets)
		for (const name of operations) {
			if (branch === (name === "agents.message")) entries.push([name, null]);
			else tools.delete(name);
		}
	for (const [name, kind] of entries) {
		const scope = kind === "watch" ? source : direct;
		if (!scope) {
			tools.delete(name);
			continue;
		}
		const tool: EveTool = {
			maximum: 1,
			async run(input, d) {
				await d.guard(scope);
				const rolledBack = Error(
					"Commitment not saved because the lease, goal or grant is no longer current",
				);
				const roster = [
					"agents.discover",
					"agents.inspect",
					"agents.create",
					"agents.propose",
				].includes(name);
				return db
					.begin(
						kind === null
							? "ISOLATION LEVEL READ COMMITTED"
							: "ISOLATION LEVEL REPEATABLE READ",
						async (tx) => {
							// Retirement locks the roster before its affected goals.
							if (roster)
								await tx`select 1 from agent_roster where person_id=${direct.personId} for update`;
							const [effect] =
								await tx`select f.operation_id,g.id as goal from commitment_goal g join commitment_task t on t.goal=g.id
 join commitment_effect f on f.task=t.id and f.revision=g.revision
 where t.id=${lease.task} and g.revision=${lease.revision} and t.execution=${direct.executionId}
 and t.fence=${lease.fence} and g.status='active' and f.operation_id=${d.id}
 and f.capability=${name} and f.evidence is null for update of g`;
							if (!effect) throw Error("Stale operation");
							const owner = branch
								? await pinTask(tx, direct, effect.goal, lease.task, true)
								: await pin(tx, direct, true);
							const files = source ? await pin(tx, source) : null;
							const pinned = Math.min(
								owner.mandateExpiresAt.getTime(),
								owner.sessionExpiresAt?.getTime() ?? Infinity,
								files?.sessionExpiresAt?.getTime() ?? Infinity,
								files?.mandateExpiresAt.getTime() ?? Infinity,
							);
							// Preserve a shorter credential lifetime for subsequent model calls.
							let cutoff = new Date(Math.min(pinned, grantCutoff(pinned)));
							const [prior] =
								await tx`select evidence from worker_receipt where operation_id=${d.id}`;
							if (prior) return { actual: 0, evidence: prior.evidence };
							const events = new Events(
								joined(tx),
								() => {
									throw Error("No intake");
								},
								clock,
							);
							let evidence: string;
							try {
								evidence = JSON.stringify(
									kind
										? await apply(events, scope, lease.revision, kind, input)
										: await tx.savepoint(async (nested) =>
												coordinate(
													nested,
													joined(nested),
													direct,
													lease,
													targets ?? [],
													name,
													input,
													clock,
													(limit) => {
														// Peer credentials constrain this receipt only, never the caller's next turn.
														cutoff = new Date(
															Math.min(cutoff.getTime(), limit),
														);
													},
												),
											),
								);
							} catch (error) {
								if (
									!(error instanceof InvalidCommitment) &&
									!(
										kind === null &&
										(error instanceof RosterDenied ||
											error instanceof DelegationDenied)
									)
								)
									throw error;
								evidence = JSON.stringify({
									error: kind
										? "Invalid or inactive commitment"
										: "Invalid or unauthorized handoff",
								});
							}
							d.signal.throwIfAborted();
							const [saved] =
								await tx`insert into worker_receipt(operation_id,evidence)
 select ${d.id},${evidence} from commitment_task t join commitment_goal g on g.id=t.goal
 where t.id=${lease.task} and t.fence=${lease.fence} and t.execution=${direct.executionId}
 and g.revision=${lease.revision} and g.status='active' and t.lease_end>clock_timestamp()
 and least(g.deadline,${cutoff}::timestamptz)>greatest(clock_timestamp(),${new Date(Math.max(Date.now(), clock().getTime()))}::timestamptz) returning operation_id`;
							if (!saved) throw rolledBack;
							return { actual: 0, evidence };
						},
					)
					.catch((error) => {
						if (error !== rolledBack) throw error;
						return {
							actual: 0,
							evidence: JSON.stringify({
								error: rolledBack.message,
							}),
						};
					});
			},
		};
		tools.set(name, () => tool);
	}
	return {
		...runtime,
		tools,
		async lookup(id, signal) {
			const [row] =
				await db`select r.evidence, f.capability, f.revision from commitment_effect f left join worker_receipt r using(operation_id) where f.task=${lease.task} and f.operation_id=${id}`;
			if (
				row?.capability === "records.discover" ||
				row?.capability === "records.open"
			) {
				// Only the local receipt proves the cost. Exposure requires a separate live check.
				const record = parseRecordMarker(row.evidence);
				const open = row.capability === "records.open";
				if (
					!record ||
					open !== !!record.ref.opened ||
					(record.ref.opened ?? record.ref.discovery) !== id
				)
					return null;
				if (
					open &&
					!(await db.begin((tx) =>
						settledRecord(
							tx,
							{ task: lease.task, revision: row.revision },
							{ discovery: record.ref.discovery },
							record.revision,
						),
					))
				)
					return null;
				return { actual: open ? 1 : 0, result: { evidence: row.evidence } };
			}
			return row?.evidence != null
				? { actual: 0, result: { evidence: row.evidence } }
				: runtime.lookup(id, signal);
		},
	};
}
