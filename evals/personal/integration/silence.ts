import type { SQL } from "bun";
import {
	type FindingFixture,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pin } from "../../../packages/commitments/goals/authority";
import { pinFinding } from "../../../packages/memory/records";
import { assessWindow, day, type Sample, silenceGrade } from "./silence-grade";

type Arm = "solo" | "team";
const processId = crypto.randomUUID();

// Disposable DB only. Keep a record even of changes reverted between samples.
// billing_usage is a view. Its holds and spending come from billing_receipts.
// The start control precedes installation. The end control follows the last sample.
export async function instrument(db: SQL) {
	await db
		.unsafe(`
 create table idle_change (relation text not null);
 create function idle_changed() returns trigger language plpgsql as $$
 begin insert into idle_change values(tg_table_name); return null; end $$;
 do $$ declare rel text; begin
 for rel in select tablename from pg_tables where schemaname='public' and tablename<>'idle_change' loop
 execute format('create trigger idle_write after insert or update or delete on %I for each row execute function idle_changed()',rel);
 execute format('create trigger idle_clear after truncate on %I for each statement execute function idle_changed()',rel);
 end loop;end $$;`)
		.simple();
}

async function observe(
	team: FindingFixture,
	arm: Arm,
	duration: number,
	emit: (sample: Sample) => void,
	intervene?: (db: SQL) => Promise<void>,
) {
	const { db, root, peer, task, publish } = team;
	const deadline = new Date(Date.now() + day + 600_000);
	let source = await publish("venue", "Original");
	await subscribeFinding(db, root, task, source.revision, "report", deadline);
	const gate = await publish("entrance", "East");
	let observing = false;
	let ineligible = false;
	let idleCalls = 0;
	let calls = 0,
		answers = 0,
		event = "";
	const model: FindingModel = {
		maximum: 1,
		async decide(input, _op, ask) {
			calls++;
			if (observing) idleCalls++;
			const response = await ask?.();
			if (
				input.revision !== source.revision ||
				(arm === "team" && response?.revision !== gate.revision)
			)
				throw Error("Missing control evidence");
			return { actual: 1, decision: { kind: "yield" } };
		},
	};
	const dispatch = () =>
		dispatchFinding(
			db,
			root,
			task,
			event,
			model,
			30000,
			arm === "team"
				? {
						peer,
						revision: gate.revision,
						deadline,
						async respond() {
							answers++;
							return "answer";
						},
					}
				: undefined,
		);

	async function control(index: number) {
		source = await publish("venue", index === 1 ? "Cedar" : "Maple", source);
		const [row] =
			await db`select id from agent_finding_event where revision=${source.revision} and recipient=${root.agentId}`;
		event = row.id;
		if (
			(await dispatch()) !== "yielded" ||
			calls !== index ||
			answers !== (arm === "team" ? index : 0)
		)
			return false;
		const [proof] =
			await db`select t.operation_id,extract(epoch from clock_timestamp())::float8*1000 as stamp from agent_finding_turn t
 join commitment_effect e using(operation_id,task) join billing_usage u using(operation_id)
 where t.task=${task} and t.event=${event} and t.outcome='yielded' and t.version is null
 and e.capability='compute' and e.evidence=t.operation_id and u.state='settled' and not u.invalid and u.spent=1 and u.held=0
 and (select count(*) from billing_usage)=${index} and (select count(*) from commitment_effect)=${index}
 and not exists(select from delivery_receipt) and not exists(select from delivery_result)`;
		if (!proof) return false;
		if (controls.includes(proof.operation_id)) return false;
		controls.push(proof.operation_id);
		controlTimes.push(proof.stamp);
		if (arm === "solo") return true;
		const [answer] =
			await db`select 1 from agent_peer_question where task=${task} and cause=${event} and operation_id=${proof.operation_id}
 and requester=${root.agentId} and responder=${peer.agentId} and revision=${gate.revision} and result='answer'`;
		return !!answer;
	}

	async function sample(): Promise<Sample> {
		const idle = (await dispatch()) === "idle";
		const row = await db.begin(async (tx) => {
			const [state] =
				await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id
 join agent_finding_subscription s on s.task=t.id and s.mandate=g.revision
 join agent_finding_event v on v.correlation=s.record_id and v.recipient=s.recipient
 where t.id=${task} and t.fence is null and t.state='waiting' and t.wake_at is null and t.reason='await finding'
 and g.status='active' and v.id=${event} and clock_timestamp()<least(g.deadline,v.expires_at,s.expires_at) for share`;
			if (
				!state ||
				!(await pinTask(tx, root, state.id, task, true)).initiative ||
				!(await pinFinding(tx, root, source.revision)) ||
				(arm === "team" &&
					(!(await pin(tx, peer, true)).initiative ||
						!(await pinFinding(tx, root, gate.revision))))
			) {
				ineligible = true;
				throw Error("Ineligible");
			}
			const [stats] =
				await tx`select extract(epoch from clock_timestamp())::float8*1000 as stamp,
 current_database()||'/'||pg_postmaster_start_time()::text as server,
 (select sum(spent)::float8-1 from billing_usage) as spent,(select sum(held)::float8 from billing_usage) as holds,
 (select count(*)::int from idle_change where relation like 'delivery_%') as notices,
 (select count(*)::int from idle_change where relation in ('commitment_effect','commitment_artifact','billing_receipts','agent_peer_question','agent_finding_turn','agent_event','worker_receipt')) as effects,
 not exists(select from idle_change) as unchanged`;
			return stats;
		});
		return {
			wall: Date.now(),
			mono: Number(process.hrtime.bigint() / 1000000n),
			database: row.stamp,
			serverId: row.server,
			processId,
			eligible: idle && row.unchanged && answers === (arm === "team" ? 1 : 0),
			calls: calls - 1,
			spent: row.spent,
			holds: row.holds,
			effects: row.effects,
			notices: row.notices,
		};
	}
	const samples: Sample[] = [];
	const controls: string[] = [];
	const controlTimes: number[] = [];

	let before = false,
		after = false,
		stopped = false;
	try {
		before = await control(1);
		if (!before) throw Error("Missing start control");
		await instrument(db);
		observing = true;
		for (;;) {
			const point = await sample();
			samples.push(point);
			emit({ ...point });
			const { gap, activity, elapsed } = assessWindow(samples);
			if (gap || activity) break;
			if (point.database <= controlTimes[0]) throw Error("Control overlap");
			if (elapsed >= duration) {
				observing = false;
				after = (await control(2)) && controlTimes[1] > point.database;
				break;
			}
			if (samples.length === 1) await intervene?.(db);
			// Passive observation only. No product wake or scheduled model turn.
			await db`select pg_sleep(${Math.min(30000, Math.max(10, duration - elapsed)) / 1000})`;
		}
	} catch {
		stopped = true;
	}
	const window = assessWindow(samples);
	// A revoked grant can prevent the next sample. Retain any observed
	// activity even when that sample could not be completed.
	const changes =
		observing && stopped
			? await db`select 1 from idle_change where relation in ('commitment_effect','commitment_artifact','billing_receipts','agent_peer_question','agent_finding_turn','agent_event','worker_receipt') or relation like 'delivery_%' limit 1`.catch(
					() => [],
				)
			: [];
	const unexpected =
		observing &&
		(changes.length > 0 || calls > 1 || answers > (arm === "team" ? 1 : 0));
	const grade = unexpected
		? "failed"
		: silenceGrade(samples, before, after && duration === day);
	const status =
		grade === "failed"
			? "activity"
			: ineligible
				? "ineligible"
				: stopped
					? "stopped"
					: window.gap
						? "gap"
						: !before || !after
							? "missing-control"
							: grade === "passed"
								? "quiet"
								: "short";
	return {
		arm,
		controls,
		controlTimes,
		before,
		after,
		stopped,
		...window,
		activity: window.activity || unexpected,
		samples,
		grade,
		status,
		idleCalls,
	};
}
export async function observeSilence(
	arm: Arm,
	duration: number,
	emit: (sample: Sample) => void = () => {},
	intervene?: (db: SQL) => Promise<void>,
) {
	if (
		!["solo", "team"].includes(arm) ||
		!Number.isSafeInteger(duration) ||
		duration < 1 ||
		duration > day
	)
		throw Error("Invalid observation");
	return withFindings((team) => observe(team, arm, duration, emit, intervene), {
		questions: arm === "team",
		observation: true,
	});
}

if (import.meta.main) {
	const mode = Bun.argv[2];
	if (!["--short", "--24h"].includes(mode))
		throw Error("Choose observation length");
	const duration = mode === "--short" ? 1000 : day;
	await Promise.all(
		(["solo", "team"] as const).map(async (arm) => {
			const write = (data: object) =>
				console.log(JSON.stringify({ arm, duration, ...data }));
			write({ stage: "start", grade: "pending" });
			const { samples, ...report } = await observeSilence(arm, duration, (s) =>
				write({ stage: "sample", ...s }),
			);
			write({ stage: "end", ...report, count: samples.length });
			if (
				!report.after ||
				report.grade === "failed" ||
				(duration === day && report.grade !== "passed")
			)
				process.exitCode = 1;
		}),
	);
}
