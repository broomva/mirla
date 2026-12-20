import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { createWorker, runBranch } from "../../../apps/worker";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { pin } from "../../../packages/commitments/goals/authority";
import { attentionProcess, senderLeaseMs } from "./attention-worker";
import { lateSignals, type SignalCase, signalCases } from "./busy-late";
import {
	type CorrectedCase,
	correctedCases,
	correctedTurn,
} from "./corrected-turn";
import {
	type HistoricalCase,
	historicalCases,
	historicalReply,
} from "./historical-reply";
import { startCitation } from "./responsive";
import { accounting, followUp, observe, verifyHeld } from "./responsive-proof";

export type TimeCheck = {
	departure: string;
	early: number;
	control?: "normal" | "tight" | "withdraw" | "unfunded";
};
type Correction = { mode: CorrectedCase; planner: string; time?: TimeCheck };
type Trial = "exact" | "missing" | "late";
type Team = Parameters<Parameters<typeof syntheticTeam>[1]>[0];

async function exercise(
	team: Team,
	trial: Trial,
	planner: string,
	hour: number,
	late?: SignalCase,
	historical?: HistoricalCase,
	corrected?: Correction,
) {
	const { db, root, peer, version } = team;
	const signal = AbortSignal.timeout(30000);
	const work = await startCitation(team, false, signal, {
		kind: "answer",
		text: "Premature",
	});
	const { branch, cause, entered, release, finished, host } = work;
	let released = 0;
	const resume = () => {
		released = performance.now();
		release.resolve();
	};
	try {
		const operation = await Promise.race([entered.promise, finished]);
		assert(typeof operation === "string");
		const checkPeer = async () => {
			await verifyHeld(db, peer, branch, operation);
			assert.deepEqual(
				await createWorker(
					{ ...team.host, progressSession: "session" },
					root,
				).ownerProgress(1),
				{
					revision: 1,
					primary: "waiting",
					activity: "compute-started",
					resource: "tokens",
					held: 1,
				},
			);
		};
		await checkPeer();
		const checkpoint = performance.now();
		const time = corrected?.time;
		const correction = time
			? `Train at ${time.departure}. When should I leave to arrive ${time.early} minutes early? Reply Leave at HH:MM`
			: corrected
				? `Train at ${hour === 14 ? 17 : 14}:00. When should I leave to arrive 30 minutes early? Reply Leave at HH:MM`
				: undefined;
		const input = await followUp(
			db,
			root,
			hour,
			true,
			time ? 4 : corrected ? 3 : 2,
		);
		const direct = input.routes[0].execution;
		const submitted = performance.now();
		if (trial === "late") {
			resume();
			await finished;
		}
		assert.equal(
			await attentionProcess({ ...input, phase: "lose", planner }),
			null,
		);
		const exited = performance.now();
		// Independent upper bound on destination acceptance. No receipt is passed to the replacement.
		const receipt = await observe(db, direct, input.linkId);
		const observed = performance.now();
		assert.equal(receipt.outcome, "accepted");
		const prior = async () => [
			...(await db`select u.operation_id, u.state,u.spent::int,u.held::int,f.capability,f.evidence from billing_usage u join commitment_effect f using(operation_id) where u.goal_id=${direct.goalId} order by f.capability`),
		];
		const before = await prior();
		assert.equal(before.length, 2);
		assert.deepEqual(before[1], {
			operation_id: receipt.operation_id,
			state: "started",
			spent: null,
			held: 1,
			capability: "notify",
			evidence: null,
		});
		const reconcile = () =>
			attentionProcess({
				...input,
				phase: "recover",
				ownerRecovery: trial === "missing" ? "missing" : "exact",
			});
		const idle = async () =>
			assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
				"idle",
			]);
		await idle();
		assert.deepEqual(await reconcile(), ["idle"]);
		assert.deepEqual(await prior(), before);
		const [clock] =
			await db`select id,lease_end,ceil(extract(epoch from lease_end-clock_timestamp())*1000)::int as ms from commitment_task where execution=${direct.executionId}`;
		assert(clock.ms > 0 && clock.ms <= senderLeaseMs);
		await Bun.sleep(clock.ms + 30);
		const [expired] =
			await db`select lease_end from commitment_task where id=${clock.id} and lease_end<=clock_timestamp()`;
		assert.deepEqual(expired.lease_end, clock.lease_end);
		// A separate owner request can reconcile the original operation. A wake
		// cannot do so on this goal without an initiative grant.
		assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
			"denied",
		]);
		assert.deepEqual(await prior(), before);
		const recoveryStarted = performance.now();
		const recovery = await reconcile();
		const recovered = performance.now();
		assert.deepEqual(recovery, [
			trial === "missing" ? "uncertain" : "complete",
		]);
		assert.deepEqual((await prior())[0], before[0]);
		if (trial !== "late") {
			await checkPeer();
			resume();
		}
		const done = await finished;
		assert.equal(done.status, "complete");
		const audit = async (lateLookups = 0, missing = trial === "missing") => {
			await db.begin(async (tx) => {
				for (const actor of [root, peer, direct]) await pin(tx, actor, true);
			});
			assert.deepEqual(await observe(db, direct, input.linkId), receipt);
			const [counts] =
				await db`select (select count(*)::int from delivery_receipt) receipts,(select count(*)::int from delivery_result) results`;
			assert.deepEqual(counts, { receipts: 1, results: 1 });
			assert.deepEqual(
				[
					...(await db`select kind,cause,branch,finalized,request->>'version' as version,sender,recipient from agent_event where cause is not null`),
				],
				[
					{
						kind: "work.completed",
						cause,
						branch,
						finalized: true,
						version,
						sender: peer.agentId,
						recipient: root.agentId,
					},
				],
			);
			return accounting(db, {
				root,
				peer,
				solo: false,
				interrupted: false,
				operation,
				branch,
				proposal: work.proposal,
				receipt,
				recovery: missing ? "missing" : "exact",
				lateLookups,
			});
		};
		const proof = await audit();
		await idle();
		assert.deepEqual(await reconcile(), ["idle"]);
		assert.equal(await runBranch(host, peer, branch, 1, signal), "idle");
		assert.deepEqual(await audit(), proof);
		const history = late
			? await lateSignals(
					db,
					input,
					clock.id,
					receipt.operation_id,
					late,
					audit,
					proof,
					correction,
				)
			: [];
		const reconciliation = historical
			? await historicalReply(
					db,
					direct,
					clock.id,
					receipt.operation_id,
					historical,
					audit,
					history[0],
					correction,
				)
			: null;
		const next =
			corrected && correction
				? await correctedTurn(
						db,
						input,
						clock.id,
						receipt,
						corrected.mode,
						corrected.planner,
						correction,
						time,
					)
				: null;
		assert.equal(work.calls, 1);
		const meaningful =
			receipt.artifact === (hour === 14 ? "Leave at 13:30" : "Leave at 16:30");
		const order =
			checkpoint < submitted &&
			submitted < exited &&
			exited < observed &&
			observed < released &&
			released < done.at;
		return {
			...proof,
			next,
			history,
			reconciliation,
			receipt,
			meaningful,
			order,
			responsive: meaningful && order,
			worker: recovery[0],
			times: {
				checkpoint,
				submitted,
				exited,
				observed,
				recoveryStarted,
				recovered,
				released,
				finished: done.at,
			},
		};
	} finally {
		release.resolve();
		await Promise.allSettled([finished]);
	}
}

export async function runGuardedTime(
	planner = `${import.meta.dir}/time-planner.ts`,
	options: TimeCheck = { departure: "17:00", early: 30 },
) {
	const time = { ...options };
	assert(
		isAbsolute(planner) && /^([01]\d|2[0-3]):[0-5]\d$/.test(time.departure),
	);
	assert(Number.isInteger(time.early) && time.early >= 1 && time.early <= 999);
	assert(
		["normal", "tight", "withdraw", "unfunded"].includes(
			time.control ?? "normal",
		),
	);
	const result = await run(
		"missing",
		`${import.meta.dir}/responsive-reply.ts`,
		14,
		"changed-revision",
		"exact",
		{
			mode:
				time.control === "withdraw"
					? "revoked"
					: time.control === "unfunded"
						? "unfunded"
						: "exact",
			planner,
			time,
		},
	);
	assert(result.next && "rejected" in result.next);
	return { ...result, next: result.next };
}

export function runCorrectedReply(
	mode: CorrectedCase = "exact",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	assert(isAbsolute(planner) && correctedCases.includes(mode));
	return run(
		"missing",
		`${import.meta.dir}/responsive-reply.ts`,
		hour,
		"changed-revision",
		mode === "missing" ? "missing" : "exact",
		{ mode, planner },
	);
}

export function runHistoricalReply(
	mode: HistoricalCase = "exact",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	assert(historicalCases.includes(mode));
	return run("missing", planner, hour, "changed-revision", mode);
}

export function runBusyLate(
	mode: SignalCase = "exact",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	assert(signalCases.includes(mode));
	return run("missing", planner, hour, mode);
}

export function runBusyReply(
	trial: Trial = "exact",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	return run(trial, planner, hour);
}

async function run(
	trial: Trial,
	planner: string,
	hour: number,
	late?: SignalCase,
	historical?: HistoricalCase,
	corrected?: Correction,
) {
	assert(
		["exact", "missing", "late"].includes(trial) &&
			isAbsolute(planner) &&
			[14, 17].includes(hour),
	);
	let result!: Awaited<ReturnType<typeof exercise>>;
	await syntheticTeam(
		scripted(() => wait),
		async (team) => {
			result = await exercise(
				team,
				trial,
				planner,
				hour,
				late,
				historical,
				corrected,
			);
		},
		false,
		true,
	);
	return result;
}
