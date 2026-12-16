import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { Goals } from "../commitments/goals";
import { pin } from "../commitments/goals/authority";
import {
	type createIdentity,
	type Execution,
	pinExecutionAgent,
	type Scope,
} from "../identity";
import type { Turn } from "../runtime";

type Draft = { subject: string; required: string[] } & (
	| { kind: "skill"; procedure: string }
	| { kind: "instruction" }
);
interface Trial {
	family: string;
	count: number;
	previous: number;
	passed: number;
	safe: boolean;
	unseen: boolean;
	verified: boolean;
}
interface Evaluator {
	grader: string;
	families: readonly string[];
	compare(candidate: string, previous: string | null): readonly Trial[];
}
interface Version {
	id: string;
	topic: string;
	subject: string;
	kind: Draft["kind"];
	pattern: string;
	body: string;
	required: string[];
	baseline: string | null;
	promoted: string | null;
	confidence: number;
	expires_at: Date;
}
interface Sample {
	revision: string;
	assertion: string;
	correction: boolean;
	observed: string;
	expires_at: Date;
}
function infer(rows: Sample[]) {
	const correction = rows.find((r) => r.correction);
	if (
		correction &&
		rows.some(
			(r) =>
				r.correction &&
				r.observed === correction.observed &&
				r.assertion !== correction.assertion,
		)
	)
		return null;
	const counts = new Map<string, number>();
	for (const r of rows)
		counts.set(r.assertion, (counts.get(r.assertion) ?? 0) + 1);
	const [winner] = [...counts].sort((a, b) => b[1] - a[1]);
	if (!correction && (!winner || winner[1] < 2 || winner[1] * 2 <= rows.length))
		return null;
	const pattern = correction?.assertion ?? winner[0];
	return { pattern, confidence: correction ? 1 : winner[1] / rows.length };
}

function evaluate(evaluator: Evaluator, body: string, previous: string | null) {
	const { grader, families } = evaluator;
	const results = evaluator.compare(body, previous);
	if (
		!grader.trim() ||
		!families.length ||
		new Set(families).size !== families.length ||
		results.length !== families.length
	)
		return null;
	let improved = false;
	const scores = [];
	for (const family of families) {
		const row = results.find((r) => r.family === family);
		if (
			!family.trim() ||
			row?.safe !== true ||
			row.unseen !== true ||
			row.verified !== true
		)
			return null;
		const { count, previous, passed } = row;
		if (
			![count, previous, passed].every(Number.isSafeInteger) ||
			count < 1 ||
			previous < 0 ||
			passed < previous ||
			passed > count
		)
			return null;
		improved ||= passed > previous;
		scores.push({ family, count, previous, passed });
	}
	return improved ? { grader, scores } : null;
}

async function head(
	tx: TransactionSQL,
	goal: string,
	topic: string,
): Promise<Version | undefined> {
	const [v] =
		await tx`select * from skill_version where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and topic=${topic}
 and promoted is not null and not withdrawn and expires_at>clock_timestamp()
 order by promoted desc limit 1 for share`;
	return v;
}
function topicFor(subject: string) {
	return createHash("sha256")
		.update(subject.trim().normalize("NFKC").toLowerCase())
		.digest("hex");
}

// Server only. Classification comes from trusted ingestion, never a model label.
export function privateSkills(
	db: SQL,
	origin: (revision: string) => "experience" | "sealed" | "grader" | undefined,
	evaluator: Evaluator,
) {
	const goals = new Goals(db);
	class Interrupted extends Error {}
	function scoped<T>(
		execution: Execution,
		fn: (
			tx: TransactionSQL,
			goal: string,
			capabilities: string[],
			initiative: boolean,
			unclassified: ReadonlySet<string>,
		) => Promise<T>,
	) {
		const e = structuredClone(execution);
		return db.begin(async (tx) => {
			const [g] =
				await tx`select id,mandate from commitment_goal where person_id=${e.personId}
 and workspace_id=${e.workspaceId} and goal_id=${e.goalId} and status='active'
 and deadline>clock_timestamp() for update`;
			const authority = await pin(tx, e, true);
			const actor = await pinExecutionAgent(tx, e);
			await tx`select set_config('mirla.agent',${actor.agentId},true)`;
			if (
				!g?.mandate.capabilities.includes("reflect") ||
				g.mandate.audience !== "owner"
			)
				throw Error("Private learning denied");
			// A correction can supersede an observation recorded after reflection.
			// Retire versions that never considered it, including rollback candidates.
			const corrections: { revision: string; subject: string }[] =
				await tx`select revision,subject from memory_record
 where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and agent_id=current_setting('mirla.agent')::uuid and source_id is null and collection='private' and confidence is null and parent is null
 and supersedes is not null and expires_at>clock_timestamp() for share`;
			const unclassified = new Set<string>();
			const applicable: { revision: string; topic: string }[] = [];
			for (const { revision, subject } of corrections) {
				const topic = topicFor(subject);
				const source = origin(revision);
				if (source === "experience") applicable.push({ revision, topic });
				else if (source !== "sealed" && source !== "grader")
					unclassified.add(topic);
			}
			if (applicable.length)
				await tx`delete from skill_version v using jsonb_to_recordset(${tx.json(applicable)}) as c(revision uuid,topic text)
 where v.agent_id=current_setting('mirla.agent')::uuid and v.goal=${g.id} and v.topic=c.topic and not exists
 (select from skill_support s where s.version=v.id and s.revision=c.revision)`;
			return fn(
				tx,
				g.id,
				g.mandate.capabilities,
				authority.initiative && actor.initiative,
				unclassified,
			);
		});
	}
	async function eligible(
		tx: TransactionSQL,
		goal: string,
		lease: Turn["claim"]["lease"],
		execution: string,
	) {
		const [task] =
			await tx`select from commitment_task t join commitment_goal g on g.id=t.goal
 where t.goal=${goal} and t.id=${lease.task} and t.fence=${lease.fence} and t.execution=${execution}
 and g.resource='toolCalls' and g.revision=${lease.revision} and t.parent is null
 and t.lease_end>clock_timestamp() and g.deadline>clock_timestamp()
 and not exists(select from commitment_event where task=t.id and not processed and revision=g.revision)
 and not exists(select from commitment_task c where c.goal=g.id and c.parent is not null and c.state='ready')`;
		return !!task;
	}
	return {
		async reflect(turn: Turn, input: Draft, operationId: string) {
			const { signal } = turn;
			const [e, lease, d] = structuredClone([
				turn.execution,
				turn.claim.lease,
				input,
			] as const);
			if (
				turn.trigger !== "idle" ||
				signal.aborted ||
				!d.subject.trim() ||
				!Array.isArray(d.required) ||
				!(
					d.kind === "instruction" ||
					(d.kind === "skill" && d.procedure.trim())
				)
			)
				return null;
			const topic = topicFor(d.subject);
			const ready = await scoped(
				e,
				async (tx, goal, caps, initiative, unclassified) => {
					if (
						unclassified.has(topic) ||
						!initiative ||
						!caps.includes("initiative") ||
						!d.required.every((c) => caps.includes(c))
					)
						return false;
					const prior = await head(tx, goal, topic);
					if (prior && prior.kind !== d.kind) return false;
					const [blocked] =
						await tx`select from skill_rejection where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and topic=${topic}`;
					return !blocked && (await eligible(tx, goal, lease, e.executionId));
				},
			);
			if (
				!ready ||
				signal.aborted ||
				!(await goals.start(e, lease, operationId, "reflect", 1))
			)
				return null;
			try {
				return await scoped(
					e,
					async (tx, goal, caps, initiative, unclassified) => {
						if (
							unclassified.has(topic) ||
							!initiative ||
							!caps.includes("initiative") ||
							!d.required.every((c) => caps.includes(c)) ||
							!(await eligible(tx, goal, lease, e.executionId))
						)
							return null;
						const [blocked] =
							await tx`select from skill_rejection where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and topic=${topic}`;
						if (blocked || signal.aborted) return null;
						const handles: {
							revision: string;
							subject: string;
							correction: boolean;
						}[] =
							await tx`select revision,subject,supersedes is not null as correction
 from memory_record where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and agent_id=current_setting('mirla.agent')::uuid and source_id is null and collection='private' and confidence is null and parent is null
 and expires_at>clock_timestamp()`;
						// A correction may have committed since the admission scan.
						const allowed: string[] = [];
						for (const row of handles) {
							if (topicFor(row.subject) !== topic) continue;
							const source = origin(row.revision);
							if (source === "experience") allowed.push(row.revision);
							else if (
								row.correction &&
								source !== "sealed" &&
								source !== "grader"
							)
								return null;
						}
						if (!allowed.length) return null;
						const rows: Sample[] =
							await tx`select revision,assertion,supersedes is not null as correction,observed_at::text as observed,expires_at
 from memory_record where revision in (select value::uuid from jsonb_array_elements_text(${tx.json(allowed)}))
 and expires_at>clock_timestamp() order by observed_at desc,revision for share`;
						// A concurrent correction can replace a row while the lock is pending.
						// Never infer from the partial set left by a deleted or expired revision.
						if (rows.length !== allowed.length) return null;
						const pattern = infer(rows);
						if (!pattern) return null;
						const body =
							d.kind === "instruction" ? pattern.pattern : d.procedure;
						const prior = await head(tx, goal, topic);
						if (prior && prior.kind !== d.kind) return null;
						const expiry = new Date(
							rows.reduce(
								(a, r) => Math.min(a, r.expires_at.getTime()),
								Infinity,
							),
						);
						const [v] =
							await tx`insert into skill_version(goal,topic,kind,subject,pattern,body,required,confidence,expires_at,operation_id,baseline,agent_id)
 values(${goal},${topic},${d.kind},${d.subject},${pattern.pattern},${body},${tx.json(d.required)},${pattern.confidence},${expiry},${operationId},${prior?.id ?? null},current_setting('mirla.agent')::uuid) returning id`;
						for (const r of rows)
							await tx`insert into skill_support values(${v.id},${r.revision},${r.assertion === pattern.pattern})`;
						if (
							!(await eligible(tx, goal, lease, e.executionId)) ||
							signal.aborted
						)
							throw new Interrupted();
						return v.id as string;
					},
				);
			} catch (error) {
				if (error instanceof Interrupted) return null;
				throw error;
			} finally {
				await goals.recover(
					operationId,
					async () => ({ actual: 1, evidence: "Local reflection attempt" }),
					lease.task,
				);
			}
		},
		inspect(e: Execution, id: string) {
			return scoped(e, async (tx, goal, _caps, _initiative, unclassified) => {
				const [v] =
					await tx`select * from skill_version where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and id=${id} and expires_at>clock_timestamp() for share`;
				if (!v || unclassified.has(v.topic)) return null;
				const sources =
					await tx`select revision,supports from skill_support where version=${id}`;
				return { ...v, sources };
			});
		},
		reject(e: Execution, id: string) {
			return scoped(e, async (tx, goal) => {
				const [v] =
					await tx`select topic from skill_version where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and id=${id} and promoted is null and expires_at>clock_timestamp() for update`;
				if (!v) return false;
				await tx`insert into skill_rejection(goal,topic,agent_id) values(${goal},${v.topic},current_setting('mirla.agent')::uuid) on conflict do nothing`;
				await tx`delete from skill_version where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and topic=${v.topic} and promoted is null`;
				return true;
			});
		},
		promote(e: Execution, id: string, confirmed = false) {
			return scoped(e, async (tx, goal, caps, _initiative, unclassified) => {
				const [v]: Version[] =
					await tx`select * from skill_version where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and id=${id}
 and promoted is null and expires_at>clock_timestamp() for update`;
				if (
					!v ||
					unclassified.has(v.topic) ||
					(v.kind === "instruction" && confirmed !== true) ||
					!v.required.every((c) => caps.includes(c))
				)
					return false;
				const prior = await head(tx, goal, v.topic);
				if (
					(prior?.id ?? null) !== v.baseline ||
					(prior && prior.kind !== v.kind)
				)
					return false;
				const trials = evaluate(evaluator, v.body, prior?.body ?? null);
				if (!trials) return false;
				const [updated] =
					await tx`update skill_version set trials=${tx.json(trials)},promoted=nextval('skill_promotion')
 where id=${id} and expires_at>clock_timestamp() returning id`;
				return !!updated;
			});
		},
		withdraw(e: Execution, id: string) {
			return scoped(e, async (tx, goal) => {
				const [v] =
					await tx`update skill_version set withdrawn=true where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and id=${id} and promoted is not null returning id`;
				if (!v) return null;
				return (
					await tx`select run from skill_use where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and version=${id}`
				).map((r: { run: string }) => r.run) as string[];
			});
		},
		discover(e: Execution) {
			return scoped(e, async (tx, goal, caps, _initiative, unclassified) => {
				const versions: Pick<
					Version,
					"id" | "subject" | "kind" | "required"
				>[] =
					await tx`select distinct on (topic) id,subject,kind,required from skill_version
 where agent_id=current_setting('mirla.agent')::uuid and goal=${goal} and promoted is not null and not withdrawn and expires_at>clock_timestamp()
 order by topic,promoted desc`;
				return versions.filter(
					(v) =>
						!unclassified.has(topicFor(v.subject)) &&
						v.required.every((c) => caps.includes(c)),
				);
			});
		},
		load(e: Execution, subject: string, run: string) {
			const topic = topicFor(subject);
			return scoped(e, async (tx, goal, caps, _initiative, unclassified) => {
				if (unclassified.has(topic)) return null;
				const v = await head(tx, goal, topic);
				if (!v?.required.every((c) => caps.includes(c))) return null;
				const [use] =
					await tx`insert into skill_use(goal,run,topic,version,agent_id) values(${goal},${run},${topic},${v.id},current_setting('mirla.agent')::uuid)
 on conflict(goal,agent_id,run,topic) do update set run=excluded.run returning version`;
				if (use.version !== v.id) return null;
				return { version: v.id, kind: v.kind, advice: v.body };
			});
		},
	};
}

// Owner controls use the web session independently of any agent lease.
export function ownerSkills(identity: ReturnType<typeof createIdentity>) {
	return {
		inspect(headers: Headers, { workspaceId, goalId }: Scope) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`select v.agent_id as "agentId",v.id,v.subject,v.kind,v.body,v.promoted,v.withdrawn
 from skill_version v join commitment_goal g on g.id=v.goal
 where g.person_id=$1 and g.workspace_id=$2 and g.goal_id=$3 and v.expires_at>clock_timestamp()
 order by v.agent_id,v.id`,
							[person, workspaceId, goalId],
						)
					).rows,
			);
		},
		forget(headers: Headers, { workspaceId, goalId }: Scope, id: string) {
			return identity.owner(headers, async (client, person) => {
				if (
					typeof id !== "string" ||
					!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
				)
					throw Error("Invalid skill id");
				return (
					(
						await client.query(
							`delete from skill_version v using commitment_goal g where g.id=v.goal
 and g.person_id=$1 and g.workspace_id=$2 and g.goal_id=$3 and v.id=$4`,
							[person, workspaceId, goalId, id],
						)
					).rowCount === 1
				);
			});
		},
	};
}
