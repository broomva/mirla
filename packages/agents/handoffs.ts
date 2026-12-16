import type { SQL, TransactionSQL } from "bun";
import { InvalidCommitment } from "../commitments/events";
import { Goals, type Lease } from "../commitments/goals";
import { pinTask } from "../commitments/goals/agents";
import { pin } from "../commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../identity";
import { forAgent, validRequestId } from "./index";

export const operations = [
	"agents.discover",
	"agents.inspect",
	"agents.propose",
	"agents.create",
	"agents.delegate",
	"agents.cancel",
	"agents.message",
];

function requireInput(ok: unknown): asserts ok {
	if (!ok) throw new InvalidCommitment("Invalid handoff");
}
function validText(text: string) {
	return !text.includes("\0") && !/[\uD800-\uDFFF]/u.test(text);
}
function label(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		value.length <= 2048 &&
		validText(value)
	);
}
function fields(value: object, allowed: string[]) {
	requireInput(
		value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(value).every((k) => allowed.includes(k)),
	);
}

// Called inside the worker's fenced receipt transaction. Targets are admitted
// by the host, never reconstructed from a model-supplied execution handle.
export async function coordinate(
	tx: TransactionSQL,
	client: SQL,
	e: Execution,
	l: Lease,
	targets: readonly Execution[],
	name: string,
	input: string,
	clock: () => Date,
	limitReceipt: (deadline: number) => void,
) {
	let p = null;
	try {
		// Check decoded keys and values before jsonb comparison, including replay.
		p = JSON.parse(input, (key, value) => {
			requireInput(
				validText(key) && (typeof value !== "string" || validText(value)),
			);
			return value;
		});
	} catch {
		throw new InvalidCommitment("Invalid JSON");
	}
	requireInput(
		p && typeof p === "object" && !Array.isArray(p) && label(e.agentId),
	);
	const [t] =
		await tx`select t.parent,t.goal,t.assignment,g.deadline from commitment_task t join commitment_goal g on g.id=t.goal
 where t.id=${l.task} and t.execution=${e.executionId} and t.fence=${l.fence} and g.revision=${l.revision}
 and g.status='active' and least(t.lease_end,g.deadline)>clock_timestamp() for update of g`;
	if (!t) throw Error("Stale lease");
	await pinTask(tx, e, t.goal, l.task, true);
	requireInput(!!t.parent === (name === "agents.message"));
	const goals = new Goals(client);
	const roster = forAgent(client, e);
	async function currentTargets(recipient?: string) {
		const current = new Map<string, Execution>();
		for (const target of targets) {
			if (
				!target.agentId ||
				current.has(target.agentId) ||
				(recipient !== undefined && target.agentId !== recipient) ||
				target.personId !== e.personId ||
				target.workspaceId !== e.workspaceId ||
				target.goalId !== e.goalId ||
				target.grantRevision !== e.grantRevision ||
				target.sourceId !== null ||
				target.agentId === e.agentId
			)
				continue;
			try {
				const authority = await pin(tx, target, true);
				const limit = Math.min(
					authority.mandateExpiresAt.getTime(),
					authority.sessionExpiresAt?.getTime() ?? Infinity,
				);
				if (
					authority.initiative &&
					Math.max(Date.now(), clock().getTime()) < limit
				) {
					limitReceipt(limit);
					current.set(target.agentId, target);
				}
			} catch (error) {
				// A host snapshot may outlive an individual peer's grant.
				if (!(error instanceof ExecutionDenied)) throw error;
			}
		}
		return current;
	}
	switch (name) {
		case "agents.discover": {
			fields(p, []);
			const self = await roster.discover();
			const peers = [];
			for (const target of (await currentTargets()).values()) {
				const [peer] =
					await tx`select agent_id as "agentId",name,responsibility from agent_identity where person_id=${e.personId} and agent_id=${target.agentId ?? null} and revision=${target.agentRevision ?? null} and state='active' and initiative`;
				if (peer) peers.push(peer);
			}
			return { ...self, peers };
		}
		case "agents.inspect": {
			fields(p, ["agentId"]);
			requireInput(p.agentId === e.agentId);
			const branches =
				await tx`select t.id,t.state,t.share::float8,a.agent_id as recipient from commitment_task t join agent_task a on a.task=t.id where t.parent=${l.task} and t.revision=${l.revision}`;
			return {
				agent: await roster.inspect(p.agentId),
				branches,
				remaining: await goals.available(e, l),
			};
		}
		case "agents.create":
			return { agentId: await roster.create(p) };
		case "agents.propose":
			await roster.propose(p);
			return { pending: true };
		case "agents.cancel": {
			fields(p, ["branch"]);
			requireInput(label(p.branch));
			const [child] =
				await tx`select state from commitment_task where parent=${l.task} and id::text=${p.branch} and revision=${l.revision}`;
			requireInput(child && child.state !== "complete");
			if (child.state !== "cancelled") await goals.cancelBranch(e, l, p.branch);
			return { cancelled: p.branch };
		}
	}
	requireInput(validRequestId(p.requestId) && label(p.kind ?? name));
	const root = t.parent ?? l.task;
	const [prior] =
		await tx`select ev.id,ev.branch,ev.kind,ev.revision,ev.request=${p}::jsonb as same,
 case when ev.cause is null then a.sender else a.receiver end as origin
 from agent_event ev join agent_task a on a.task=ev.branch where (case when ev.cause is null then ev.correlation else ev.branch end)=${l.task}
 and ev.correlation=${root} and ev.sender=${e.agentId} and ev.request_id=${p.requestId}`;
	if (prior) {
		requireInput(
			prior.same &&
				prior.origin === e.executionId &&
				prior.revision === l.revision &&
				(t.parent
					? prior.branch === l.task && prior.kind === p.kind
					: prior.kind === "delegation.requested"),
		);
		return { event: prior.id, branch: prior.branch, kind: prior.kind };
	}
	let branch = l.task,
		recipient: string,
		kind: string,
		cause: string | null = null;
	if (name === "agents.delegate") {
		fields(p, ["requestId", "recipient", "outcome", "stop", "inputs", "share"]);
		requireInput(
			label(p.outcome) &&
				label(p.stop) &&
				Number.isSafeInteger(p.share) &&
				p.share > 0,
		);
		requireInput(
			p.inputs && typeof p.inputs === "object" && !Array.isArray(p.inputs),
		);
		for (const [k, v] of Object.entries(p.inputs))
			requireInput(
				label(k) &&
					label(v) &&
					Object.hasOwn(t.assignment.inputs, k) &&
					t.assignment.inputs[k] === v,
			);
		requireInput(p.recipient === null || label(p.recipient));
		const target =
			p.recipient === null
				? undefined
				: (await currentTargets(p.recipient)).get(p.recipient);
		requireInput(p.recipient === null || target);
		recipient = p.recipient ?? e.agentId;
		kind = "delegation.requested";
		branch = await goals.delegate(
			e,
			l,
			{
				outcome: p.outcome,
				stop: p.stop,
				inputs: p.inputs,
				capabilities: ["compute", "initiative", "agents.message"],
			},
			p.share,
			target,
		);
	} else {
		fields(p, ["requestId", "cause", "kind", "resource", "version", "gap"]);
		requireInput(
			name === "agents.message" &&
				label(p.cause) &&
				[
					"message.received",
					"evidence.published",
					"approval.requested",
					"work.completed",
					"work.declined",
				].includes(p.kind),
		);
		const [request] =
			await tx`select id,sender from agent_event where branch=${branch} and id::text=${p.cause} and recipient=${e.agentId} and kind='delegation.requested' and revision=${l.revision} and expires_at>clock_timestamp()`;
		requireInput(request);
		cause = request.id;
		recipient = request.sender;
		kind = p.kind;
		const [count] =
			await tx`select count(*)::int as n,bool_or(kind in ('work.completed','work.declined')) as closed from agent_event where branch=${branch} and cause is not null`;
		requireInput(!count.closed && count.n < (kind.startsWith("work.") ? 8 : 7));
		if (p.gap !== undefined)
			requireInput(
				label(p.gap) &&
					!("resource" in p || "version" in p) &&
					kind !== "evidence.published",
			);
		else
			requireInput(
				label(p.resource) &&
					label(p.version) &&
					Object.hasOwn(t.assignment.inputs, p.resource) &&
					t.assignment.inputs[p.resource] === p.version,
			);
	}
	const [event] =
		await tx`insert into agent_event(owner_id,sender,recipient,branch,revision,correlation,cause,kind,request_id,request,expires_at)
 values(${e.personId},${e.agentId},${recipient},${branch},${l.revision},${root},${cause},${kind},${p.requestId},${p},${t.deadline}) on conflict do nothing returning id`;
	requireInput(event);
	if (cause && !kind.startsWith("work.")) {
		const id = `agent/${event.id}`;
		await tx`insert into commitment_event(task,revision,event_id) values(${root},${l.revision},${id})`;
		await tx`update commitment_task set state='ready',reason=${id},wake_at=null where id=${root} and state='waiting'`;
	}
	return { event: event.id, branch, kind };
}

// Read at inference time. Never add a sibling's checkpoint or private history
// to the parent's journal. A version identifier alone is not proof.
export async function inbox(
	db: SQL,
	e: Execution,
	l: Lease,
	clock: () => Date = () => new Date(),
) {
	return db.begin(async (tx) => {
		const [t] =
			await tx`select t.goal,least(t.lease_end,g.deadline) as cutoff from commitment_task t join commitment_goal g on t.goal=g.id where t.id=${l.task} and t.execution=${e.executionId} and t.fence=${l.fence} and g.revision=${l.revision} and g.status='active' and least(t.lease_end,g.deadline)>clock_timestamp() for update of g`;
		if (!t) throw Error("Stale lease");
		const authority = await pinTask(tx, e, t.goal, l.task, true);
		// Credential locks can outlast the lease or goal. Fence the read itself.
		const cutoff = new Date(
			Math.min(
				t.cutoff.getTime(),
				authority.mandateExpiresAt.getTime(),
				authority.sessionExpiresAt?.getTime() ?? Infinity,
			),
		);
		const now = new Date(Math.max(Date.now(), clock().getTime()));
		return tx`select ev.id,ev.schema_version,ev.sender,ev.recipient,ev.kind,ev.correlation,ev.cause,ev.branch,ev.revision,ev.expires_at,
 case when ev.cause is null then
 coalesce((select jsonb_object_agg(input.key,jsonb_build_object('version',input.value,'artifact',ref.artifact,
 'gap',case when ref.version is null then 'Evidence unavailable' end))
 from jsonb_each_text(b.assignment->'inputs') input
 left join commitment_artifact ref on ref.goal=b.goal and ref.resource=input.key and ref.version::text=input.value and ref.current), '{}'::jsonb)
 end as inputs,
 ev.request->>'resource' as resource,ev.request->>'version' as version,a.artifact,
 case when ev.cause is null then null when ev.request ? 'gap' then ev.request->>'gap'
 when a.version is null then 'Evidence unavailable' end as gap
 from agent_event ev join commitment_task b on b.id=ev.branch
 join agent_identity i on i.agent_id=ev.sender join agent_task atask on atask.task=b.id
 join agent_assignment s on s.execution_id=case when ev.cause is null then atask.sender else atask.receiver end
 join identity_execution x on x.execution_id=s.execution_id and x.grant_revision=${e.grantRevision}
 left join "session" credential on credential.id=x.session_id and credential."userId"=x.person_id
 left join identity_link link on link.link_id=x.link_id and link.person_id=x.person_id
 left join commitment_artifact a on a.goal=b.goal and a.resource=ev.request->>'resource' and a.version::text=ev.request->>'version' and a.current
 where ev.owner_id=${e.personId} and ev.recipient=${e.agentId} and ev.revision=${l.revision}
 and least(ev.expires_at,${cutoff}::timestamptz)>greatest(clock_timestamp(),${now}::timestamptz)
 and (credential."expiresAt">greatest(clock_timestamp(),${now}::timestamptz) or (link.link_id is not null and link.revoked_at is null))
 and i.state='active' and i.revision=s.agent_revision and b.goal=${t.goal}
 and ((ev.cause is null and ev.branch=${l.task}) or (ev.cause is not null and ev.correlation=${l.task}
 and ((ev.kind='work.completed' and ev.finalized and b.state='complete') or (ev.kind='work.declined' and ev.finalized and b.state='cancelled')
 or (ev.kind not in ('work.completed','work.declined') and (
 b.state<>'cancelled' or exists (
 select from agent_event decline where decline.branch=ev.branch and decline.cause=ev.cause
 and decline.revision=ev.revision and decline.kind='work.declined' and decline.finalized
 and decline.sequence>ev.sequence))))))
 order by ev.sequence`;
	});
}
