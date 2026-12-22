import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { isAbsolute } from "node:path";
import { createSupervisor } from "../../../apps/worker/supervisor";
import { spawnSupervisorChild } from "../../../apps/worker/supervisor-process";
import { envelope } from "../../../packages/commitments/events";
import { digest } from "../../../packages/sandbox";
import { prepareOutreach } from "./agent-outreach";
import { withPickup } from "./discovery-fixture";
import type { DiscoveryChildConfig } from "./supervisor-child";

export type OutreachTrial =
	| "failure"
	| "urgent"
	| "later"
	| "noise"
	| "quiet"
	| "private"
	| "revoked"
	| "unavailable"
	| "crash"
	| "cancel";

export type TimingSetup = {
	minutesLeft: number | null;
	reviewIn: number | null;
	changes: readonly (number | null)[];
};
export function runSupervisedOutreach(
	trial: OutreachTrial,
	plannerModule?: string,
	timing?: TimingSetup,
) {
	if (plannerModule !== undefined && !isAbsolute(plannerModule))
		throw Error("Absolute local planner path required");
	return withPickup(
		true,
		trial !== "private",
		1,
		async (db, source, reopen) => {
			const [{ database }] = await db`select current_database() as database`;
			const { key, direct, link } = await prepareOutreach(
				db,
				source,
				1,
				trial === "quiet" || trial === "failure" ? trial : "useful",
			);
			await db`create table supervisor_inference_log(mandate_id text,kind text,operation_id text,pid int,proposal text,seen int,seen_version int,allowed boolean,answer jsonb)`;
			if (timing) {
				await db`create table outreach_review(person text primary key, minutes int not null check(minutes>0),version int not null)`;
				if (timing.reviewIn !== null)
					await db`insert into outreach_review values('owner',${timing.reviewIn},1)`;
			}
			const { supervisor, pids } = pickupSupervisor({
				mode: "discovery",
				mandateId: "pickup",
				database,
				direct,
				source,
				hex: key.toString("hex"),
				outreach: true,

				crash: trial === "crash" ? "after-intake" : undefined,
				experiment: {
					reviewChanges: timing?.changes,
					plannerModule,
					fault:
						trial === "revoked" || trial === "cancel" || trial === "unavailable"
							? trial
							: undefined,
				},
			});
			try {
				await supervisor.start();
				const initial = await supervisor.waitFor(
					(s) => s.mandates.pickup.dispatches === 1 && s.active === 0,
				);
				assert.equal(initial.mandates.pickup.lastStatus, "idle");
				const choices = ["East", "West"];
				const body = JSON.stringify({
					current: "Closed",
					choices,
					minutesLeft: timing ? timing.minutesLeft : 30,
					reviewIn: timing ? undefined : trial === "later" ? 15 : 45,
				});
				const id = digest(body);
				await db`insert into snapshot values(${id},${body})`;
				await db`insert into catalog values(${id},${JSON.stringify(choices)}::text::jsonb)`;
				const change = {
					id,
					resource: trial === "noise" ? "other" : "holds",
					version: 2,
					occurredAt: new Date(),
					parent: null,
				};
				const signature = createHmac("sha256", key)
					.update(envelope(source, change))
					.digest();
				const intake = await supervisor.receive("pickup", change, signature);
				assert.equal(
					intake.status,
					trial === "crash" ? "child_lost" : "accepted",
				);
				if (intake.status === "accepted")
					assert.equal(intake.wakes.length, trial === "noise" ? 0 : 1);
				const settled = await supervisor.waitFor(
					(s) =>
						s.active === 0 &&
						s.mandates.pickup.dispatches >= (trial === "noise" ? 1 : 2) &&
						["idle", "uncertain", "stale_authority"].includes(
							s.mandates.pickup.state,
						),
				);
				const gate = settled.mandates.pickup.lastStatus;
				// Observe the original outcome before replay can provide a second stimulus.
				const [before] =
					await db`select (select count(*)::int from supervisor_inference_log) as calls,(select count(*)::int from delivery_discovery_receipt) as notices`;
				const replay = await supervisor.receive("pickup", change, signature);
				assert.equal(replay.wakes.length, 0);
				await supervisor.stop();
				const audit = await reopen();
				const calls = await audit`select * from supervisor_inference_log`;
				const notices = await audit`select * from delivery_discovery_receipt`;
				const requests = await audit`select * from worker_owner_decision`;
				const work = await audit`select * from worker_discovery`;
				const usage =
					await audit`select *,spent::int as cost,held::int as reserved from billing_usage`;
				const batches = await audit`select * from personal_batch`;
				const evidence = await audit`select b.id, p.revision as policy,
 case when p.quiet_start is null and p.quiet_end is null then false
 when p.quiet_start=time '00:00' and p.quiet_end=time '00:00' then true end as quiet,
 exists(select from pg_trigger where tgrelid='delivery_discovery_receipt'::regclass
 and tgname='refuse' and tgenabled in ('O','A')) as refusal from personal_batch b
 join personal_evidence e on e.batch=b.id and e.subscription=b.subscription
 join delivery_discovery_policy p on p.subscription=b.subscription
 join personal_change c on c.version=e.version
 where c.event_id=${id} and c.resource='holds' and c.version=2 and c.source=${source.sourceId}
 and c.person_id=${source.personId} and c.workspace_id=${source.workspaceId} and c.goal_id=${source.goalId}`;
				const [counts] =
					await audit`select (select count(*)::int from commitment_task) as tasks,(select count(*)::int from commitment_goal) as goals,(select count(*)::int from delivery_receipt) as assigned,(select count(*)::int from billing_cancellations) as cancellations,(select notify from identity_goal) as notify`;
				assert.equal(counts.tasks + counts.goals + counts.assigned, 0);
				assert.equal(before.calls, calls.length);
				assert.equal(before.notices, notices.length);
				assert(
					calls.length <= 1 && notices.length <= 1 && requests.length <= 1,
				);
				const w = work[0],
					op = usage[0],
					request = requests[0],
					receipt = notices[0];
				const joined =
					batches.length === 1 &&
					batches[0].claimed &&
					evidence.length === 1 &&
					evidence[0].id === batches[0].id &&
					(intake.status === "child_lost" ||
						intake.wakes[0] === batches[0].id) &&
					work.length === 1 &&
					calls.length === 1 &&
					usage.length === 1 &&
					w.batch === batches[0].id &&
					w.revision === id &&
					w.version === 2 &&
					w.agent_id === source.agentId &&
					w.operation === `discovery/${w.batch}` &&
					calls[0].operation_id === w.operation &&
					calls[0].pid === pids.at(-1) &&
					op.operation_id === w.operation &&
					op.person_id === source.personId &&
					op.goal_id === source.goalId &&
					op.workspace_id === source.workspaceId &&
					op.resource === "tokens" &&
					Number(op.maximum) === 1 &&
					!op.invalid;
				const validRequest =
					joined &&
					request?.batch === w.batch &&
					request.revision === id &&
					request.owner_id === "owner" &&
					request.question ===
						"The North branch closed. Where should the hold move?" &&
					JSON.stringify(request.choices) === JSON.stringify(choices);
				const accepted =
					validRequest &&
					w.state === "done" &&
					receipt?.batch === w.batch &&
					receipt.operation_id === w.operation &&
					receipt.subscription === batches[0].subscription &&
					receipt.policy === evidence[0].policy &&
					receipt.agent_id === direct.agentId &&
					receipt.revision === id &&
					receipt.version === 2 &&
					receipt.suggestion_person === "owner" &&
					receipt.link === link.link_id &&
					receipt.channel === "local" &&
					receipt.notice ===
						"A decision is waiting. Review your private request.";
				const known =
					joined &&
					op.state === "settled" &&
					op.cost === 1 &&
					op.reserved === 0;
				let timingProof = null;
				if (timing && joined) {
					const [live] = await audit<
						{ minutes: number; version: number }[]
					>`select minutes,version from outreach_review where person='owner'`;
					const [snapshot] =
						await audit`select body from snapshot where revision=${w.revision}`;
					if (snapshot && digest(snapshot.body) === id) {
						const call = calls[0];
						timingProof = {
							quiet: evidence[0].quiet as boolean | null,
							refusal: evidence[0].refusal as boolean,
							intake: intake.status,
							restarts: settled.mandates.pickup.restarts,
							minutesLeft: JSON.parse(snapshot.body).minutesLeft as
								| number
								| null,
							seen: call.seen as number | null,
							version: call.seen_version as number | null,
							allowed: call.allowed as boolean | null,
							answer: call.answer as {
								note: string | null;
								ask?: string[];
								notify?: true;
							} | null,
							final: live ?? null,
						};
					}
				}
				const ignored =
					trial === "noise" &&
					!batches.length &&
					!calls.length &&
					!work.length &&
					!usage.length &&
					!requests.length &&
					!notices.length;
				return {
					timingProof,
					calls: calls.length,
					notices: notices.map((n: { notice: string }) => n.notice),
					assigned: counts.assigned,
					held: op?.reserved ?? (ignored ? 0 : null),
					spent: known ? op.cost : ignored ? 0 : null,
					replayWakes:
						replay.status === "accepted" ? replay.wakes.length : null,
					replayStatus: replay.status,
					state: w?.state ?? null,
					proposal: calls[0]?.proposal ?? null,
					gate,
					requests: requests.length,
					privateNote: w?.note ?? null,
					accepted: !!accepted,
					validRequest: !!validRequest,
					joined: !!joined,
					cancellations: counts.cancellations,
					notify: counts.notify,
					pids,
					operation: w?.operation ?? null,
					billingState: op?.state ?? null,
					evidence:
						ignored ||
						(known &&
							(!request || validRequest) &&
							(!receipt || accepted) &&
							matchesDiscoveryOutcome({
								proposal: calls[0].proposal,
								gate,
								state: w.state,
								note: w.note,
								request: !!request,
								receipt: !!receipt,
							}))
							? "complete"
							: "pending",
				};
			} finally {
				await supervisor.stop();
			}
		},
	);
}

export function matchesDiscoveryOutcome({
	proposal,
	gate,
	state,
	note,
	request,
	receipt,
}: {
	proposal: string | null;
	gate: string | null;
	state: string;
	note: string | null;
	request: boolean;
	receipt: boolean;
}) {
	if (state === "withheld")
		return (
			(proposal === "ask" || proposal === "silent" || proposal === "note") &&
			(gate === "withheld" || gate === "denied") &&
			!request &&
			!receipt &&
			note === null
		);
	if (state !== "done") return false;
	switch (proposal) {
		case "ask":
			return (
				request &&
				note === null &&
				(receipt
					? gate === "notified"
					: gate === "withheld" || gate === "denied")
			);
		case "note":
			return gate === "noted" && !!note?.trim() && !request && !receipt;
		case "silent":
			return gate === "quiet" && note === null && !request && !receipt;
		default:
			return false;
	}
}

export function pickupSupervisor(
	setup: Omit<DiscoveryChildConfig, "attempt" | "reviewDeadline">,
) {
	const pids: number[] = [];
	const maxDurationMs = 20_000;
	// A replacement inherits the original cutoff, including child startup.
	let reviewDeadline: number | undefined;
	const supervisor = createSupervisor({
		enabled: true,
		maxConcurrent: 1,
		maxRestarts: 1,
		baseBackoffMs: 25,
		maxBackoffMs: 100,
		maxDurationMs,
		onEvent(event) {
			if (event.type === "started" && setup.experiment?.reviewEvent)
				reviewDeadline = Date.now() + maxDurationMs;
		},
		shutdownTimeoutMs: 1500,
	});
	supervisor.register({
		id: "pickup",
		async open(attempt, signal) {
			const config = { ...setup, attempt, reviewDeadline };
			const child = await spawnSupervisorChild(
				{
					entry: `${import.meta.dir}/supervisor-child.ts`,
					env: {
						PATH: process.env.PATH,
						MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
						SUPERVISOR_CHILD_CONFIG: JSON.stringify(config),
					},
				},
				signal,
			);
			pids.push(child.pid);
			return child;
		},
	});
	return { supervisor, pids, deadline: () => reviewDeadline };
}
