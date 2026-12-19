import type { SQL, TransactionSQL } from "bun";
import { Goals } from "../../packages/commitments/goals";
import { pinTask } from "../../packages/commitments/goals/agents";
import { ledger } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";
import { pinFinding } from "../../packages/memory/records";
import {
	bindRequirement,
	type Claim,
	type Observation,
	openRequired,
	type Policy,
	type Requirement,
	supportFor,
	validPolicy,
} from "./claims";
import { type Ask, type PeerRoute, peerQuestion } from "./peer";
import { joined } from "./tools";

export type { PeerRoute } from "./peer";

export interface FindingModel {
	maximum: number;
	decide(
		input: {
			outcome: string;
			subject: string;
			assertion: string;
			revision: string;
			artifact: string;
		},
		operation: string,
		ask?: Ask,
		read?: () => Promise<readonly Observation[]>,
	): Promise<{
		actual: number;
		decision:
			| { kind: "yield" }
			| { kind: "publish"; artifact: string; claim?: Claim };
	}>;
}

async function root(tx: TransactionSQL, e: Execution, task: string) {
	const [g] =
		await tx`select g.id,g.revision,t.assignment,t.fence,t.state,t.wake_at,t.checkpoint,t.reason
 from commitment_goal g join commitment_task t on t.goal=g.id
 where g.person_id=${e.personId} and g.workspace_id=${e.workspaceId} and g.goal_id=${e.goalId}
 and t.id=${task} and t.parent is null and g.status='active' and g.deadline>clock_timestamp()
 for update of g,t`;
	if (
		!g ||
		!e.agentId ||
		!(await pinTask(tx, e, g.id, task, true)).initiative ||
		!["records.read", "initiative", "compute", "publish"].every((c) =>
			g.assignment.capabilities.includes(c),
		)
	)
		throw Error("Standing mandate unavailable");
	return g;
}

// Trusted setup for a dedicated root. A subscription never grants a read.
export async function subscribeFinding(
	db: SQL,
	execution: Execution,
	task: string,
	revision: string,
	target: string,
	until: Date,
	requirement?: Requirement,
) {
	const e = structuredClone(execution),
		expires = new Date(until),
		requested = structuredClone(requirement);
	return db.begin(async (tx) => {
		const g = await root(tx, e, task);
		const ref = await pinFinding(tx, e, revision);
		if (
			!ref ||
			g.fence ||
			g.checkpoint ||
			g.state !== "ready" ||
			!Object.hasOwn(g.assignment.inputs, target)
		)
			throw Error("Invalid subscription");
		const policy =
			requested === undefined
				? null
				: await bindRequirement(tx, e, ref, requested);
		const [sub] =
			await tx`insert into agent_finding_subscription(task,mandate,recipient,agent_revision,authority,project,record_id,target,expires_at,initial_revision,requirement)
 select ${task},${g.revision},${e.agentId},${e.agentRevision},${e.grantRevision},${ref.projectId},${ref.recordId},${target},${expires},${ref.revision},${policy ? JSON.stringify(policy) : null}::text::jsonb
 where ${expires}>clock_timestamp() and exists(select from commitment_artifact where goal=${g.id} and resource=${target} and current and version=${g.assignment.inputs[target]})
 returning task`;
		if (!sub) throw Error("Unavailable target");
		await tx`update commitment_task set state='waiting',reason='await finding',wake_at=null where id=${task}`;
	});
}

// Setup locks the current revision. The record has one head, so a different
// current revision with a base is a successor regardless of wall-clock order.
async function eligible(
	tx: TransactionSQL,
	e: Execution,
	task: string,
	event: string,
) {
	const g = await root(tx, e, task);
	const [s] =
		await tx`select s.requirement,s.requirement is null as unrestricted,s.target,s.expires_at,v.revision,v.sender,v.correlation,v.project,v.cause,h.version,h.artifact
 from agent_finding_subscription s join agent_finding_event v on v.correlation=s.record_id and v.project=s.project and v.recipient=s.recipient
 join memory_disclosure d on d.grant_id=v.revision and d.grant_id<>s.initial_revision and d.base=v.cause
 join commitment_artifact h on h.goal=${g.id} and h.resource=s.target and h.current
 where s.task=${task} and s.mandate=${g.revision} and s.recipient=${e.agentId} and s.agent_revision=${e.agentRevision}
 and s.authority=${e.grantRevision} and v.id=${event} and v.owner_id=${e.personId} and s.expires_at>clock_timestamp()
 and v.expires_at>clock_timestamp() and d.current for share of s,v,d,h`;
	if (!s || (!s.unrestricted && !validPolicy(s.requirement))) return null;
	const ref = await pinFinding(tx, e, s.revision);
	if (
		!ref ||
		ref.author !== s.sender ||
		ref.recordId !== s.correlation ||
		ref.projectId !== s.project
	)
		return null;
	return { g, s, ref };
}

// Only the local dispatcher supplies event IDs. Never accept an assertion
// from the envelope. Lock the same lineage again before publishing.
export async function dispatchFinding(
	db: SQL,
	execution: Execution,
	task: string,
	event: string,
	model: FindingModel,
	ttlMs = 60000,
	route?: PeerRoute,
	// A trusted, read-only host veto. Pin dependencies before publication
	// and recheck them at commit. This cannot relax the subscription policy.
	allowPublication?: (tx: TransactionSQL, artifact: string) => Promise<boolean>,
) {
	const e = structuredClone(execution);
	if (allowPublication !== undefined && typeof allowPublication !== "function")
		throw Error("Invalid publication guard");
	const maximum = model.maximum;
	const claim = await db.begin(async (tx) => {
		const match = await eligible(tx, e, task, event);
		if (!match) return null;
		const { g, s, ref } = match;
		// A failed publication transaction leaves no artifact or terminal turn.
		// Steering invalidates the old fence; within one mandate require lease
		// expiry and a newer correction. Neither case substitutes for settlement.
		const [retired] = await tx`update agent_finding_turn t set outcome='stale'
 from commitment_task c, commitment_effect f, billing_usage u, agent_finding_event v
 where t.task=${task} and t.outcome is null and c.id=t.task
 and v.id=t.event and v.id<>${event}
 and (t.mandate<${g.revision} or
 (t.mandate=${g.revision} and c.fence=t.fence and c.lease_end<=clock_timestamp()
 and c.reason='finding pending' and c.state='waiting' and c.wake_at is null and v.correlation=${ref.recordId}))
 and f.task=t.task and f.operation_id=t.operation_id and f.revision=t.mandate
 and f.capability='compute' and f.evidence=t.operation_id
 and u.operation_id=f.operation_id and u.state='settled' and not u.invalid and u.held=0
 returning t.fence`;
		if (g.fence && retired?.fence === g.fence) {
			await tx`update commitment_task set fence=null,lease_end=null,execution=null,reason='await finding' where id=${task}`;
		} else if (
			g.fence ||
			g.wake_at ||
			g.state !== "waiting" ||
			g.reason !== "await finding"
		)
			return null;
		const [blocked] =
			await tx`select 1 where exists(select from agent_finding_turn where task=${task} and (event=${event} or outcome is null))
 or exists(select from commitment_event where task=${task} and not processed)
 or exists(select from commitment_task where parent=${task})`;
		if (blocked) return null;
		await tx`update commitment_task set state='ready' where id=${task} and state='waiting' and reason='await finding'`;
		const goals = new Goals(joined(tx));
		const turn = await goals.claim(e, task, g.revision, ttlMs);
		if (!turn || turn.events.length) throw Error("Finding lease unavailable");
		const operation = crypto.randomUUID();
		if (!(await goals.start(e, turn.lease, operation, "compute", maximum)))
			throw Error("Unresolved operation");
		await tx`insert into agent_finding_turn(task,mandate,event,operation_id,fence,base)
 values(${task},${g.revision},${event},${operation},${turn.lease.fence},${s.version})`;
		// An expired lease with no decision must not look like an ordinary
		// recoverable model turn to the generic worker.
		await tx`update commitment_task set state='waiting',reason='finding pending',wake_at=null where id=${task}`;
		const final = await eligible(tx, e, task, event);
		if (
			!final ||
			final.s.version !== s.version ||
			final.ref.summary !== ref.summary
		)
			throw Error("Expired finding");
		await goals.available(e, turn.lease);
		return {
			lease: turn.lease,
			policy: s.requirement as Policy | null,
			questions: turn.assignment.capabilities.includes("records.ask"),
			operation,
			base: s.version,
			input: {
				outcome: turn.assignment.outcome,
				subject: ref.subject,
				assertion: ref.assertion,
				revision: ref.revision,
				artifact: s.artifact as string,
			},
		};
	});
	if (!claim) return "idle";
	const { lease, operation, base, input } = claim;
	// No transaction spans inference. Loss of the decision leaves the hold
	// and turn pending. Never issue a replacement inference on lease expiry.
	const exchange =
		route && claim.questions
			? peerQuestion(
					db,
					e,
					lease,
					operation,
					event,
					route,
					async (tx, beforeDecision) => {
						const match = await eligible(tx, e, task, event);
						return match?.g.assignment.capabilities.includes("records.ask") &&
							(!beforeDecision || match.s.version === base)
							? match.ref
							: null;
					},
				)
			: null;
	const observed = new Map<string, Observation>();
	let closed = false,
		used = false;
	let answer: string | null = null;
	const read = claim.policy
		? async () => {
				if (closed || used) return [];
				used = true;
				const policy = claim.policy;
				if (!policy) return [];
				const refs = await db.begin(async (tx) => {
					const match = await eligible(tx, e, task, event);
					const [live] =
						await tx`select 1 from agent_finding_turn f join commitment_task t on f.task=t.id and f.fence=t.fence
 join billing_usage b on f.operation_id=b.operation_id where f.operation_id=${operation} and f.outcome is null and t.execution=${e.executionId}
 and b.state='started' and not b.invalid and t.lease_end>clock_timestamp()`;
					if (
						!match ||
						!live ||
						match.s.version !== base ||
						JSON.stringify(match.s.requirement) !== JSON.stringify(policy)
					)
						return [];
					const rows = await openRequired(tx, e, policy);
					const budget = await ledger(tx).inspect(e);
					if (
						budget.cancelled ||
						budget.blocked ||
						!(await eligible(tx, e, task, event)) ||
						(await new Goals(joined(tx)).available(e, lease)) < 0
					)
						return [];
					return rows;
				});
				if (closed) return [];
				for (const ref of refs) observed.set(ref.revision, ref);
				return structuredClone(refs);
			}
		: undefined;
	const ask =
		exchange && claim.policy
			? async (...args: []) => {
					if (closed) return null;
					const ref = await exchange.ask(...args);
					if (!ref || closed) return null;
					answer = ref.revision;
					observed.set(ref.revision, structuredClone(ref));
					return ref;
				}
			: exchange?.ask;
	const { actual, decision } = structuredClone(
		await (async () => {
			try {
				return await model.decide(input, operation, ask, read);
			} finally {
				closed = true;
				exchange?.close();
			}
		})(),
	);
	// An untyped adapter can return usage without a usable decision.
	// Record that uncertainty without converting it into a settled turn.
	const complete =
		decision?.kind === "yield" ||
		(decision?.kind === "publish" &&
			typeof decision.artifact === "string" &&
			decision.artifact.trim().length > 0);
	const receipt = await new Goals(db).recover(
		operation,
		async () => ({ actual, evidence: complete ? operation : null }),
		task,
	);
	if (!complete || receipt !== operation) throw Error("Unverified usage");
	return db.begin(async (tx) => {
		const match = await eligible(tx, e, task, event);
		const goals = new Goals(joined(tx));
		const budget = await ledger(tx).inspect(e);
		const charge = budget.receipts.find((r) => r.operationId === operation);
		if (
			budget.cancelled ||
			budget.blocked ||
			charge?.state !== "settled" ||
			charge.spent !== actual ||
			(await goals.available(e, lease)) < 0
		)
			throw Error("Budget unavailable");
		let outcome = "stale",
			version: string | null = null;
		let support = null;
		if (
			match &&
			JSON.stringify(match.s.requirement) === JSON.stringify(claim.policy) &&
			match.s.version === base &&
			(!exchange || (await exchange.valid(tx)))
		) {
			if (decision.kind === "publish" && claim.policy)
				support = await supportFor(
					tx,
					e,
					claim.policy,
					match.ref,
					decision,
					observed,
					answer,
				);
			if (
				decision.kind === "publish" &&
				(claim.policy === null || support) &&
				(!allowPublication ||
					(await allowPublication(tx, decision.artifact)) === true)
			) {
				const result = await goals.publish(
					e,
					lease,
					match.s.target,
					base,
					decision.artifact,
				);
				if (result.conflict) throw Error("Target changed");
				version = result.version;
				outcome = "published";
			} else if (decision.kind === "yield") outcome = "yielded";
		}
		await goals.checkpoint(
			e,
			lease,
			{
				progress: "finding reviewed",
				evidence: [event],
				questions: [],
				artifacts: version ? [version] : [],
			},
			{ reason: "await finding", at: null },
		);
		const [saved] =
			await tx`update agent_finding_turn set outcome=${outcome},version=${version},support=${support ? JSON.stringify(support) : null}::text::jsonb
 where operation_id=${operation} and fence=${lease.fence} and outcome is null returning task`;
		if (
			!saved ||
			(outcome !== "stale" &&
				(!(await eligible(tx, e, task, event)) ||
					(exchange && !(await exchange.valid(tx)))))
		)
			throw Error("Stale finding");
		if (
			support &&
			claim.policy &&
			decision.kind === "publish" &&
			match &&
			!(await supportFor(
				tx,
				e,
				claim.policy,
				match.ref,
				decision,
				observed,
				answer,
			))
		)
			throw Error("Stale support");
		if (
			version &&
			allowPublication &&
			decision.kind === "publish" &&
			(await allowPublication(tx, decision.artifact)) !== true
		)
			throw Error("Stale publication");
		return outcome;
	});
}
