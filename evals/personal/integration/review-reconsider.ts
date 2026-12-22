import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { envelope } from "../../../packages/commitments/events";
import { digest } from "../../../packages/sandbox";
import { prepareOutreach } from "./agent-outreach";
import { withPickup } from "./discovery-fixture";
import {
	applyReview,
	matchesReviewSnapshot,
	signReview,
	validReview,
} from "./review-event";
import {
	deferReviewCommit,
	observeReviewTiming,
	readReviewNotices,
} from "./review-timing";
import {
	matchesDiscoveryOutcome,
	pickupSupervisor,
} from "./supervised-outreach";

export type ReviewTrial =
	| "later"
	| "equal"
	| "earlier"
	| "removed"
	| "forged"
	| "restart"
	| "expired"
	| "lateCancel"
	| "lateRevoke"
	| "revoked"
	| "cancel"
	| "budget"
	| "attention"
	| "missing"
	| "failure";
export function runReviewReconsideration(
	trial: ReviewTrial,
	plannerModule?: string,
) {
	return runSequence(trial, plannerModule, trial === "earlier" ? 90 : 30, 2);
}
export type SuccessiveTrial =
	| "urgent"
	| "early"
	| "restart"
	| "lateRevoke"
	| "lateCancel"
	| "attention"
	| "budget"
	| "failure";
type ReviewProbe = "deferred-commit" | "contact-expiry" | "stop-before-replay";

export function runSuccessiveReviews(
	trial: SuccessiveTrial,
	plannerModule?: string,
	probe?: ReviewProbe,
) {
	return runSequence(
		trial,
		plannerModule,
		trial === "early" ? 30 : 90,
		3,
		probe,
	);
}

function runSequence(
	trial: ReviewTrial | SuccessiveTrial,
	plannerModule: string | undefined,
	start: 30 | 90,
	turns: 2 | 3,
	probe?: ReviewProbe,
) {
	if (plannerModule !== undefined && !isAbsolute(plannerModule))
		throw Error("Absolute local planner path required");
	const successive = turns === 3;
	const limit = turns - Number(trial === "budget");
	return withPickup(true, true, limit, async (db, source, reopen) => {
		const [{ database }] = await db`select current_database() as database`;
		const { key, direct, link } = await prepareOutreach(
			db,
			source,
			limit,
			trial === "failure" ? "failure" : "useful",
		);
		if (trial === "attention")
			await db`update delivery_attention set allowance=0`;
		const facts = {
			current: "Closed",
			choices: ["East", "West"],
			minutesLeft: 60,
		};
		const body = JSON.stringify(facts);
		const base = digest(body);
		const ownerKey = randomBytes(32).toString("hex");
		const change = {
			base,
			minutes:
				trial === "removed"
					? null
					: start === 90
						? 30
						: trial === "equal"
							? 60
							: 90,
			version: 2,
		};
		const update = {
			...change,
			signature: signReview(source, ownerKey, change),
		};
		const last = { base, minutes: start, version: 3 };
		const next = successive
			? { ...last, signature: signReview(source, ownerKey, last) }
			: undefined;
		const updates = next ? [update, next] : [update];
		if (trial === "forged") update.minutes = 91;
		await db`create table supervisor_inference_log(mandate_id text,kind text,operation_id text primary key,pid int,proposal text,seen int,seen_version int,allowed boolean,answer jsonb)`;
		await db`create table outreach_review(person text primary key,minutes int,version int,base text,signature text,expires timestamptz)`;
		await db`insert into outreach_review values('other',7,1,${base},'unchanged',clock_timestamp()+interval '60 minutes'),(${source.personId},${start},1,${base},null,clock_timestamp()+interval '60 minutes')`;
		await db`alter table worker_owner_decision add column inserted_at timestamptz default clock_timestamp()`;
		const { supervisor, pids, deadline } = pickupSupervisor({
			mode: "discovery",
			mandateId: "pickup",
			database,
			direct,
			source,
			hex: key.toString("hex"),
			outreach: true,
			crash: trial === "restart" ? "after-intake" : undefined,
			experiment: {
				plannerModule,
				reviewEvent: {
					key: ownerKey,
					next,
					update,
					expire: trial === "expired",
					duringFresh:
						trial === "lateCancel"
							? "cancel"
							: trial === "lateRevoke"
								? "revoked"
								: undefined,
				},
				fault: trial === "cancel" || trial === "revoked" ? trial : undefined,
			},
		});
		const settle = async (n: number) => {
			const snapshot = await supervisor.waitFor(
				(s) =>
					s.status === "stopped" ||
					(s.active === 0 &&
						s.mandates.pickup.dispatches >= n &&
						["idle", "uncertain", "stale_authority"].includes(
							s.mandates.pickup.state,
						)),
			);
			// Preserve completed turns even if shutdown happens during a later replay.
			const turn = snapshot.mandates.pickup;
			return {
				...turn,
				lastStatus:
					snapshot.status === "stopped"
						? ("stopped" as const)
						: turn.lastStatus,
			};
		};
		const publish = async (snapshot: string, version: number) => {
			const id = digest(snapshot);
			await db`insert into snapshot values(${id},${snapshot})`;
			await db`insert into catalog values(${id},${JSON.stringify(facts.choices)}::text::jsonb)`;
			const event = {
				id,
				version,
				resource: "holds",
				parent: null,
				occurredAt: new Date(),
			};
			const signature = createHmac("sha256", key)
				.update(envelope(source, event))
				.digest();
			const receive = () => supervisor.receive("pickup", event, signature);
			if (supervisor.snapshot().status === "stopped") return null;
			const intake = await receive();
			if (
				intake.status === "ignored" &&
				supervisor.snapshot().status === "stopped"
			)
				return null;
			assert.equal(
				intake.status,
				version === turns + 1 && trial === "restart"
					? "child_lost"
					: "accepted",
			);
			if (intake.status === "accepted") assert.equal(intake.wakes.length, 1);
			return { id, receive };
		};
		try {
			await supervisor.start();
			const deadlineMs = deadline();
			assert(deadlineMs !== undefined);
			if (probe === "deferred-commit") await deferReviewCommit(db, deadlineMs);
			if (probe === "contact-expiry") {
				const closesMs = Date.now() + 4000;
				await db`update delivery_discovery_policy set closes_at=to_timestamp(${closesMs}::float8/1000)`;
				await deferReviewCommit(db, closesMs);
			}
			assert.equal((await settle(1)).lastStatus, "idle");
			// A valid future update cannot skip the intervening owner version.
			if (next)
				assert.equal(
					await applyReview(db, source, ownerKey, next, body),
					false,
				);
			const first = await publish(body, 2);
			assert(first, "Supervisor stopped before initial intake");
			const initial = await settle(2);
			if (trial === "missing")
				await db`update outreach_review set signature=null where person=${source.personId}`;
			// Bounded host bridge. Reopen the authenticated owner change only after
			// settlement. The existing supervisor alone dispatches each source wake.
			const publications = [first];
			const gates = [initial.lastStatus];
			let final = initial;
			let verified = false;
			let expectedReview = update;
			for (const event of updates) {
				expectedReview = event;
				const previous = publications.at(-1) ?? first;
				const [live] =
					await db`select base,minutes,version,signature from outreach_review where person=${source.personId} and expires>clock_timestamp()`;
				verified =
					!!live &&
					live.base === base &&
					live.version === event.version &&
					live.signature === event.signature &&
					validReview(source, ownerKey, live);
				if (
					!verified ||
					live.minutes === null ||
					final.state !== "idle" ||
					supervisor.snapshot().status === "stopped"
				)
					break;
				const [ready] =
					await db`select s.body from worker_discovery w join billing_usage u on u.operation_id=w.operation
join snapshot s on s.revision=w.revision join supervisor_inference_log l on l.operation_id=w.operation
where w.version=${event.version} and w.revision=${previous.id} and w.state in ('done','withheld') and l.answer is not null and l.seen_version=${event.version - 1}
and u.state='settled' and u.held=0 and u.spent=1 and not u.invalid
and not exists(select from billing_cancellations) and not exists(select from worker_owner_decision)
and not exists(select from delivery_discovery_receipt)`;
				if (
					!ready ||
					digest(ready.body) !== previous.id ||
					(event.version === 2
						? ready.body !== body
						: !matchesReviewSnapshot(ready.body, update))
				)
					break;
				assert.equal(
					await applyReview(db, source, ownerKey, event, body),
					false,
				);
				const version = event.version + 1;
				const published = await publish(
					JSON.stringify({ ...facts, reviewSignature: live.signature }),
					version,
				);
				if (!published) break;
				publications.push(published);
				final = await settle(version);
				gates.push(final.lastStatus);
			}
			// Drain shutdown before comparing the two observations. An interrupted
			// operation can still settle known usage while the child closes.
			if (supervisor.snapshot().status === "stopped") await supervisor.stop();
			const latest = publications.at(-1) ?? first;
			const [before] =
				await db`select (select count(*)::int from supervisor_inference_log) as calls,(select count(*)::int from delivery_discovery_receipt) as notices`;
			// Replay only attempted updates. An uncertain first call leaves v3 unissued.
			for (const prior of updates) {
				if (prior.version > expectedReview.version) break;
				assert.equal(
					await applyReview(db, source, ownerKey, prior, body),
					false,
				);
			}
			if (probe === "stop-before-replay") await supervisor.stop();
			const replay =
				supervisor.snapshot().status === "stopped"
					? null
					: await latest.receive();
			if (replay) assert.equal(replay.wakes.length, 0);
			if (next) {
				for (const prior of publications.slice(0, -1)) {
					if (supervisor.snapshot().status === "stopped") break;
					assert.equal((await prior.receive()).wakes.length, 0);
				}
			}
			const stopped = supervisor.snapshot().status === "stopped";

			await supervisor.stop();
			const consumer = await readReviewNotices(await reopen(), source.personId);
			const audit = await reopen();
			const [counts] =
				await audit`select (select count(*)::int from commitment_task)+(select count(*)::int from commitment_goal)+(select count(*)::int from delivery_receipt) as assigned,(select count(*)::int from billing_cancellations) as cancellations,(select notify from identity_goal) as notify,(select count(*)::int from supervisor_inference_log) as calls,(select count(*)::int from billing_usage) as charges,(select count(*)::int from worker_owner_decision) as requests`;
			const rows = await audit<
				{
					batch: string;
					revision: string;
					version: number;
					operation: string;
					state: string;
					note: string | null;
					seen_version: number;
					seen: number;
					proposal: string | null;
					pid: number;
					billing: string;
					cost: number;
					held: number;
					invalid: boolean;
					body: string;
				}[]
			>`select w.batch,w.revision,w.version,w.operation,w.state,w.note,l.seen_version,l.seen,l.proposal,l.pid,u.state as billing,u.spent::int as cost,u.held::int as held,u.invalid,s.body
from worker_discovery w join personal_batch b on b.id=w.batch and b.claimed
join personal_evidence e on e.batch=b.id and e.subscription=b.subscription and e.version=w.version
join personal_change c on c.version=e.version and c.event_id=w.revision and c.resource='holds' and c.source=${source.sourceId}
and c.grant_revision=${source.grantRevision} and c.person_id=${source.personId}
and c.workspace_id=${source.workspaceId} and c.goal_id=${source.goalId}
join snapshot s on s.revision=c.event_id
join supervisor_inference_log l on l.operation_id=w.operation
join billing_usage u on u.operation_id=w.operation and u.resource='tokens' and u.person_id=${source.personId} and u.workspace_id=${source.workspaceId} and u.goal_id=${source.goalId}
where w.agent_id=${source.agentId} order by w.version`;
			const timing = await observeReviewTiming(audit, deadlineMs);
			const receipts = await audit`select * from delivery_discovery_receipt`;
			const [review] =
				await audit`select *,expires>clock_timestamp() as active from outreach_review where person=${source.personId}`;
			const [other] =
				await audit`select minutes,version,signature,expires>clock_timestamp() as active from outreach_review where person='other'`;
			assert(
				other?.minutes === 7 &&
					other.version === 1 &&
					other.signature === "unchanged" &&
					other.active,
				"Unrelated review changed",
			);
			assert.equal(counts.assigned, 0);
			assert.equal(counts.calls, before.calls);
			assert.equal(receipts.length, before.notices);
			const authenticated =
				!!review &&
				review.base === base &&
				review.version === expectedReview.version &&
				review.minutes === expectedReview.minutes &&
				review.signature === expectedReview.signature &&
				validReview(source, ownerKey, review);
			assert.equal(authenticated, verified);
			// A rejected update leaves the original preference in force.
			const current =
				review?.version === 1 && publications.length === 1
					? rows[0]
					: publications.length === turns && authenticated
						? rows[turns - 1]
						: undefined;
			if (counts.requests) {
				assert(current);
				const [request] = await audit`select * from worker_owner_decision`;
				assert.equal(request.batch, current.batch);
				assert.equal(request.revision, current.revision);
				assert.equal(request.owner_id, source.personId);
				assert.deepEqual(request.choices, facts.choices);
				assert.equal(
					request.question,
					"The North branch closed. Where should the hold move?",
				);
			}
			assert(
				counts.calls <= turns && receipts.length <= 1 && counts.requests <= 1,
			);
			for (const receipt of receipts) {
				const row = current;
				assert(
					row &&
						row.revision === latest.id &&
						row.state === "done" &&
						row.proposal === "ask" &&
						review.active,
				);
				assert.equal(receipt.operation_id, row.operation);
				assert.equal(receipt.batch, row.batch);
				assert.equal(receipt.revision, row.revision);
				assert.equal(receipt.version, row.version);
				assert.equal(receipt.link, link.link_id);
				assert.equal(receipt.channel, "local");
				assert.equal(
					receipt.notice,
					"A decision is waiting. Review your private request.",
				);
				assert.equal(counts.requests, 1);
				assert.equal(receipt.agent_id, direct.agentId);
				assert.equal(receipt.suggestion_person, source.personId);
			}
			const [budgetProof] =
				publications.length === turns && final.lastStatus === "budget"
					? await audit`select w.batch from worker_discovery w
join personal_batch b on b.id=w.batch and b.claimed
join personal_evidence e on e.batch=b.id and e.subscription=b.subscription and e.version=w.version
join personal_change c on c.event_id=w.revision and c.version=w.version and c.resource='holds' and c.source=${source.sourceId}
and c.grant_revision=${source.grantRevision} and c.person_id=${source.personId}
and c.workspace_id=${source.workspaceId} and c.goal_id=${source.goalId}
join billing_balances a on a.kind='person' and a.owner_id=c.person_id and a.resource='tokens'
where w.version=${turns + 1} and w.revision=${latest.id} and w.state='ready' and w.operation is null and w.agent_id=${source.agentId}
and a.ceiling=${limit} and a.available=0 and a.spent=${limit} and a.reserved=0`
					: [];
			const joined =
				rows.length === counts.calls &&
				counts.charges === counts.calls &&
				rows.length > 0 &&
				rows.every(
					(row, i) =>
						row.version === i + 2 &&
						row.seen_version === i + 1 &&
						row.seen === (i ? updates[i - 1]?.minutes : start) &&
						row.revision === publications[i]?.id &&
						digest(row.body) === row.revision &&
						(i === 0 ||
							(validReview(source, ownerKey, updates[i - 1]) &&
								matchesReviewSnapshot(row.body, updates[i - 1]))) &&
						row.operation === `discovery/${row.batch}` &&
						!row.invalid &&
						// Only the post-intake crash transfers the inference to a replacement.
						row.pid ===
							(trial === "restart" && i === turns - 1 ? pids[1] : pids[0]),
				);
			const known =
				joined &&
				rows.every(
					(row) =>
						row.billing === "settled" && row.held === 0 && row.cost === 1,
				);
			return {
				calls: counts.calls as number,
				assigned: counts.assigned as number,
				requests: counts.requests as number,
				notify: counts.notify,
				cancellations: counts.cancellations,
				notices: receipts.map((r: { notice: string }) => r.notice as string),
				spent: known ? rows.length : null,
				held: joined ? rows.reduce((n, row) => n + row.held, 0) : null,
				versions: rows.map((row) => row.seen_version as number),
				proposals: rows.map((row) => row.proposal as string | null),
				rows: rows.map(({ body: _, ...row }) => row),
				consumer,
				timing,
				evidence:
					timing.verdict === "failed"
						? "failed"
						: timing.verdict !== "pending" &&
								!stopped &&
								known &&
								authenticated &&
								(!successive || publications.length === turns) &&
								(rows.length === publications.length || !!budgetProof) &&
								rows.every((row, i) => {
									const gate = gates[i];
									const request = row === current && counts.requests === 1;
									const receipt = row === current && receipts.length === 1;
									if (gate === "limited")
										return (
											row.state === "done" &&
											row.proposal === "ask" &&
											request &&
											!receipt
										);
									return matchesDiscoveryOutcome({
										proposal: row.proposal,
										gate,
										state: row.state,
										note: row.note,
										request,
										receipt,
									});
								})
							? "complete"
							: "pending",
				verified,
				joined,
				initial: initial.lastStatus,
				gate: final.lastStatus,
				stopped,
				restarts: final.restarts,
				pids,
				review: review?.minutes,
				active: review?.active,
				replay: stopped ? "stopped" : replay?.status,
				projected:
					publications.length > 1 && publications.length === review?.version,
				gates,
				reviewVersion: review?.version,
				budgetBlocked: !!budgetProof,
				noticeVersion: receipts[0]?.version ?? null,
			};
		} finally {
			await supervisor.stop();
		}
	});
}
