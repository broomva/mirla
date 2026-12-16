import type { SQL, TransactionSQL } from "bun";
import { pin } from "../commitments/goals/authority";
import type { createAuth, Execution } from "../identity";

export interface Agent {
	responsibility: string;
	initiative: boolean;
	homeId: string;
	agentId: string;
	name: string;
	state: "active" | "paused" | "retired";
	revision: string;
	primary: boolean;
}
export interface Proposal extends Request {
	terms: {
		tools: string;
		data: string;
		contact: string;
		duration: string;
		costCeiling: string;
	};
}
export interface Request {
	responsibility: string;
	requestId: string;
	name: string;
	revision: string;
}
type Roster = {
	person: string;
	revision: string;
	primary: string;
	capacity: number;
};
type Actor = { agentId: string; executionId: string };

export class RosterDenied extends Error {}

function requireCurrent(value: unknown): asserts value {
	if (!value) throw new RosterDenied("Agent access denied or stale revision");
}

async function lock(tx: TransactionSQL, person: string): Promise<Roster> {
	const [row] =
		await tx`select person_id as person,revision,primary_id as "primary",capacity
 from agent_roster where person_id=${person} for update`;
	requireCurrent(row);
	return row;
}

async function advance(tx: TransactionSQL, r: Roster) {
	await tx`update agent_roster set revision=default where person_id=${r.person}`;
}

// Pin the current autonomous assignment through the caller's transaction.
export async function pinAgent(
	tx: TransactionSQL,
	execution: Execution,
): Promise<Actor> {
	return pinAssignment(tx, execution, true);
}

async function pinAssignment(
	tx: TransactionSQL,
	execution: Execution,
	autonomous: boolean,
): Promise<Actor> {
	const e = { ...execution };
	if (autonomous) {
		// A creation grant can also exist before the first goal is recorded.
		const [schema] =
			await tx`select to_regclass('commitment_goal') is not null as installed`;
		if (schema.installed) {
			const [goal] =
				await tx`select status='active' and deadline>clock_timestamp() as live from commitment_goal
 where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId} for share`;
			requireCurrent(!goal || goal.live);
		}
	}
	const { initiative } = await pin(tx, e);
	if (autonomous) requireCurrent(initiative);
	requireCurrent(e.agentId);
	return { agentId: e.agentId, executionId: e.executionId };
}

// Roster and handoff keys share a byte bound for composite PostgreSQL indexes.
export function validRequestId(value: unknown): value is string {
	return label(value) && Buffer.byteLength(value, "utf8") <= 2048;
}

function label(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		value.length <= 2048 &&
		!/[\uD800-\uDFFF]/u.test(value) &&
		!value.includes("\0")
	);
}

async function request(
	tx: TransactionSQL,
	r: Roster,
	input: Request | Proposal,
	actor: Actor | null,
	create: boolean,
) {
	const { requestId, name, revision, responsibility } = input;
	requireCurrent(
		label(name) &&
			name.length <= 100 &&
			validRequestId(requestId) &&
			label(responsibility) &&
			label(revision),
	);
	const keys = ["requestId", "name", "revision", "responsibility"];
	if (!create) keys.push("terms");
	requireCurrent(Object.keys(input).every((k) => keys.includes(k)));
	// Creation provisions an inert identity only. Additional rights require separate authorization.
	let proposal = null;
	if (!create) {
		requireCurrent(
			"terms" in input &&
				input.terms &&
				typeof input.terms === "object" &&
				!Array.isArray(input.terms),
		);
		const { terms } = input;
		const { tools, data, contact, duration, costCeiling } = terms;
		proposal = { tools, data, contact, duration, costCeiling };
		requireCurrent(
			Object.keys(terms).length === 5 && Object.values(proposal).every(label),
		);
	}
	const digest = new Bun.CryptoHasher("sha256")
		.update(JSON.stringify([create, name, responsibility, revision, proposal]))
		.digest("hex");
	const [prior] =
		await tx`select digest,actor_id,execution_id,result_id from agent_request
 where person_id=${r.person} and request_id=${requestId}`;
	if (prior) {
		requireCurrent(
			prior.digest === digest &&
				prior.execution_id === (actor?.executionId ?? null) &&
				prior.actor_id === (actor?.agentId ?? null) &&
				create === (prior.result_id !== null),
		);
		return prior.result_id as string | null;
	}
	requireCurrent(r.revision === revision);
	let result: string | null = null;
	let grant: string | null = null;
	if (create) {
		const [count] =
			await tx`select count(*)::int as used from agent_identity where person_id=${r.person} and state<>'retired'`;
		requireCurrent(count.used < r.capacity);
		if (actor) {
			const [spent] = await tx`update agent_assignment set remaining=remaining-1
 where execution_id=${actor.executionId} and responsibility=${responsibility} and remaining>0 and expires_at>clock_timestamp() returning grant_id`;
			requireCurrent(spent);
			grant = spent.grant_id;
		}
		const [created] =
			await tx`insert into agent_identity(person_id,name,responsibility) values(${r.person},${name},${responsibility}) returning agent_id`;
		result = created.agent_id;
	}
	await tx`insert into agent_request(person_id,request_id,name,actor_id,execution_id,result_id,responsibility,digest,proposal,grant_id)
 values(${r.person},${requestId},${name},${actor?.agentId ?? null},${actor?.executionId ?? null},${result},${responsibility},${digest},${proposal}::jsonb,${grant})`;
	await advance(tx, r);
	return result;
}

export function agents(db: SQL, auth: ReturnType<typeof createAuth>) {
	async function owner<T>(
		headers: Headers,
		run: (tx: TransactionSQL, r: Roster) => Promise<T>,
	) {
		const session = await auth.api.getSession({
			headers,
			query: { disableCookieCache: true },
		});
		requireCurrent(session?.user.emailVerified);
		const person = session.user.id;
		return db.begin(async (tx) => {
			const r = await lock(tx, person);
			const [current] =
				await tx`select from "session" s join "user" u on u.id=s."userId"
 join identity_person p on p.person_id=u.id where s.id=${session.session.id}
 and u.id=${person} and u."emailVerified" and s."expiresAt">clock_timestamp() for share`;
			requireCurrent(current);
			return run(tx, r);
		});
	}
	function change(
		headers: Headers,
		id: string,
		revision: string,
		action: "pause" | "resume" | "retire" | "setPrimary",
	) {
		return owner(headers, async (tx, r) => {
			requireCurrent(typeof id === "string" && r.revision === revision);
			const [target] = await discover(tx, r, id);
			requireCurrent(target && target.state !== "retired");
			if (action === "setPrimary") {
				requireCurrent(target.state === "active" && id !== r.primary);
				await tx`update agent_identity set revision=default where person_id=${r.person} and agent_id in (${id},${r.primary})`;
				await tx`update agent_roster set primary_id=${id} where person_id=${r.person}`;
				return;
			}
			requireCurrent(
				(action === "pause" && id !== r.primary && target.state === "active") ||
					(action === "resume" && target.state === "paused") ||
					(action === "retire" && id !== r.primary),
			);
			const state =
				action === "pause"
					? "paused"
					: action === "resume"
						? "active"
						: "retired";
			if (state === "retired") {
				// Claims and dispatch lock the goal before pinning the agent.
				const [schema] =
					await tx`select to_regclass('agent_task') is not null as installed`;
				if (schema.installed)
					await tx`select g.id from commitment_goal g
 where g.person_id=${r.person} and g.status in ('active','paused')
 and exists(select from commitment_task t join agent_task a on a.task=t.id
 where t.goal=g.id and a.agent_id=${id}) order by g.id for update`;
			}
			await tx`update agent_identity set state=${state} where person_id=${r.person} and agent_id=${id}`;

			await advance(tx, r);
		});
	}
	function lifecycle(action: Parameters<typeof change>[3]) {
		return (headers: Headers, id: string, revision: string) =>
			change(headers, id, revision, action);
	}
	return {
		discover(headers: Headers) {
			return owner(headers, async (tx, r) => ({
				revision: r.revision,
				capacity: r.capacity,
				agents: await discover(tx, r, null),
				proposals:
					await tx`select request_id as "requestId",actor_id as "agentId",name,responsibility,proposal as terms from agent_request
 where person_id=${r.person} and result_id is null order by request_id`,
			}));
		},
		inspect(headers: Headers, id: string) {
			return owner(headers, async (tx, r) =>
				typeof id === "string"
					? ((await discover(tx, r, id))[0] ?? null)
					: null,
			);
		},
		create(headers: Headers, input: Request) {
			const draft = { ...input };
			return owner(headers, async (tx, r) => {
				const result = await request(tx, r, draft, null, true);
				requireCurrent(result);
				return result;
			});
		},
		pause: lifecycle("pause"),
		resume: lifecycle("resume"),
		retire: lifecycle("retire"),
		setPrimary: lifecycle("setPrimary"),
		configure(
			headers: Headers,
			id: string,
			revision: string,
			name: string,
			initiative: boolean,
		) {
			return owner(headers, async (tx, r) => {
				requireCurrent(
					r.revision === revision &&
						label(name) &&
						name.length <= 100 &&
						typeof initiative === "boolean",
				);
				const [changed] =
					await tx`update agent_identity set name=${name},initiative=${initiative} where person_id=${r.person} and agent_id::text=${id} and state<>'retired' returning agent_id`;
				requireCurrent(changed);
				await advance(tx, r);
			});
		},
		// Trusted dispatcher only. Never accept a model-supplied assignment.
		assign(execution: Execution, id: string, agentRevision: string) {
			const e = { ...execution };
			return db.begin(async (tx) => {
				await lock(tx, e.personId);
				requireCurrent(
					e.agentId === undefined && e.agentRevision === undefined,
				);
				const [assigned] =
					await tx`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${e.executionId},person_id,agent_id,revision from agent_identity where person_id=${e.personId}
 and agent_id::text=${id} and state='active' and revision::text=${agentRevision} returning execution_id`;
				requireCurrent(assigned);
				const bound = { ...e, agentId: id, agentRevision };
				await pin(tx, bound);
				return bound;
			});
		},
		// A zero allowance revokes the grant. Never copy this grant to a child.
		grant(
			headers: Headers,
			revision: string,
			execution: Execution,
			id: string,
			responsibility: string,
			limit: number,
			until: Date,
		) {
			const e = { ...execution };
			const deadline = new Date(until.getTime());
			return owner(headers, async (tx, r) => {
				requireCurrent(
					r.revision === revision &&
						e.personId === r.person &&
						label(responsibility) &&
						Number.isSafeInteger(limit) &&
						limit >= 0 &&
						limit < r.capacity,
				);
				const actor = await pinAssignment(tx, e, false);
				requireCurrent(actor.agentId === id);
				const [updated] =
					await tx`update agent_assignment set grant_id=gen_random_uuid(), responsibility=${responsibility},remaining=${limit},expires_at=${deadline}
 where execution_id=${actor.executionId} and (${limit}::int=0 or ${deadline}::timestamptz>clock_timestamp()) returning remaining`;
				requireCurrent(updated);
				await advance(tx, r);
			});
		},
		forAgent(execution: Execution) {
			return forAgent(db, execution);
		},
	};
}

async function discover(
	tx: TransactionSQL,
	r: Roster,
	id: string | null,
): Promise<Agent[]> {
	return tx`select agent_id as "agentId",name,responsibility,initiative,home_id as "homeId",state,revision,agent_id=${r.primary}::uuid as "primary"
 from agent_identity where person_id=${r.person} and (${id}::text is null or agent_id::text=${id})
 order by "primary" desc,agent_id`;
}

export function forAgent(db: SQL, execution: Execution) {
	const e = { ...execution };
	async function submit(input: Request | Proposal, create: boolean) {
		const draft = structuredClone(input);
		return db.begin(async (tx) => {
			const r = await lock(tx, e.personId);
			const actor = await pinAssignment(tx, e, create);
			return request(tx, r, draft, actor, create);
		});
	}
	// Without an explicit sharing grant only the acting agent is visible.
	async function self() {
		return db.begin(async (tx) => {
			const r = await lock(tx, e.personId);
			const actor = await pinAssignment(tx, e, false);
			return {
				revision: r.revision,
				agents: await discover(tx, r, actor.agentId),
			};
		});
	}
	return {
		discover: self,
		async inspect(id: string) {
			const [agent] = (await self()).agents;
			return agent.agentId === id ? agent : null;
		},
		propose: (input: Proposal) => submit(input, false),
		async create(input: Request) {
			const result = await submit(input, true);
			requireCurrent(result);
			return result;
		},
	};
}
