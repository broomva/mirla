import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import { messages } from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import { type Change, Events } from "../../../packages/commitments/events";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { pinTask } from "../../../packages/commitments/goals/agents";

import type { Execution } from "../../../packages/identity";
import type { EveModel, EveTool } from "../../../packages/runtime";
import { approvedTransit, type Transit } from "./travel-choice";

export interface ReportScope {
	transit?: Transit;
	db: SQL;
	root: Execution;
	source: Execution;
	key: (scope: Execution) => Uint8Array;
	change: Change;
	batch: string;
	report: string;
}

// Pin the root and the authenticated watch under the same goal lock used by
// publication. Neither the execution nor the report selector comes from a model.
export async function currentReport(
	tx: TransactionSQL,
	s: ReportScope,
	l: Lease,
	method = s.transit ? "transit.read" : "calendar.read",
) {
	const [task] =
		await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id
 join commitment_event w on w.task=t.id and w.revision=g.revision and w.event_id=${s.batch}
 where t.id=${l.task} and t.parent is null and t.execution=${s.root.executionId}
 and g.revision=${l.revision} and t.fence=${l.fence} and g.status='active'
 and (w.observed_by=t.fence or (${!!s.transit} and w.processed))
 and t.assignment->'inputs'->>'report'=${s.report} and t.assignment->'capabilities' ? ${method}
 and least(t.lease_end,g.deadline)>clock_timestamp() for update of g`;
	if (!task) return null;
	await pinTask(tx, s.root, task.id, l.task, true);
	const evidence = await new Events(joined(tx), s.key).evidence(
		s.source,
		s.batch,
	);
	assert.deepEqual([...evidence.changes], [s.change]);
	const [row] =
		await tx`select a.artifact from commitment_artifact a join commitment_task t on t.goal=a.goal join commitment_goal g on g.id=a.goal
 where t.id=${l.task} and a.version=${s.report} and a.resource='report' and a.current and not a.conflict
 and least(t.lease_end,g.deadline)>clock_timestamp()`;
	if (s.transit) {
		if (!(await approvedTransit(tx, s.transit))) return null;
		return row?.artifact === s.transit.finding ? s.transit.finding : null;
	}
	if (
		!row ||
		createHash("sha256")
			.update(s.report + row.artifact)
			.digest("hex") !== s.change.id
	)
		return null;
	return row.artifact as string;
}

export function readReport(s: ReportScope, l: Lease): EveTool {
	return {
		maximum: 1,
		async run(input, d) {
			await d.guard(s.source);
			if (!/^\s*\{\s*\}\s*$/.test(input))
				return {
					actual: 0,
					evidence: "Read the assigned report without selectors.",
				};
			return s.db.begin(async (tx) => {
				const artifact = await currentReport(tx, s, l);
				if (!artifact) return { actual: 0, evidence: "Report unavailable" };
				const evidence = JSON.stringify({
					read: d.id,
					version: s.report,
					batch: s.batch,
				});
				const rows = await tx`insert into worker_receipt(operation_id,evidence)
 select operation_id,${evidence} from commitment_effect f where f.task=${l.task} and f.revision=${l.revision} and f.capability=${s.transit ? "transit.read" : "calendar.read"} and f.operation_id=${d.id} and f.evidence is null
 and not exists(select from worker_receipt w join commitment_effect e using(operation_id) where e.task=f.task and e.capability=f.capability) returning operation_id`;
				return rows.length
					? { actual: 1, evidence }
					: { actual: 0, evidence: "Use the existing read receipt." };
			});
		},
	};
}

// A caller-supplied version or guessed operation is insufficient. Reopen only
// a settled read against this assignment, source batch and live lease.
export async function directCitation(
	tx: TransactionSQL,
	s: ReportScope,
	l: Lease,
	id: string,
) {
	const [receipt] =
		await tx`select w.evidence from worker_receipt w join commitment_effect f using(operation_id)
 join billing_usage b using(operation_id)
 where f.task=${l.task} and f.revision=${l.revision} and f.operation_id=${id} and f.capability=${s.transit ? "transit.read" : "calendar.read"}
 and b.state='settled' and not b.invalid and b.spent=1 and f.evidence::jsonb->>'evidence'=w.evidence for share of w,f`;
	if (
		receipt?.evidence !==
		JSON.stringify({ read: id, version: s.report, batch: s.batch })
	)
		return null;
	const artifact = await currentReport(tx, s, l);
	return artifact ? { id, artifact, version: s.report } : null;
}

// Preserve only the receipt in the journal. Project current contents into
// the planner's temporary model context and hide them after supersession.
export function directModel(
	s: ReportScope,
	l: Lease,
	model: EveModel,
	stale: boolean,
): EveModel {
	let observed = false;
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			const index = c.evidence.findIndex((item) => item.startsWith('{"read":'));
			if (index < 0) return yield* model.stream(c, d);
			await d.guard(s.source);
			const { read } = JSON.parse(c.evidence[index]);
			const record = await s.db.begin((tx) => directCitation(tx, s, l, read));
			const evidence = [...c.evidence];
			evidence[index] = JSON.stringify({
				read,
				artifact: record?.artifact ?? null,
			});
			if (record)
				await s.db`insert into travel_observation values(${d.id},${l.task},${s.report},${read})`;
			const result = yield* model.stream({ ...c, evidence }, d);
			if (record && stale && !observed) {
				observed = true;
				await new Goals(s.db).edit(s.root, "report", s.report, "Superseded");
			}
			return result;
		},
	};
}

// Record what was supplied to each model, separately from its own claims.
// The peer opens the scoped request. The planner sees only the returned citation.
export function teamModel(
	s: ReportScope,
	task: string,
	model: EveModel,
	peer: boolean,
): EveModel {
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			const [message] = messages(c) ?? [];
			const input = peer ? message?.inputs?.report : message;
			if (peer) assert(input?.artifact || (s.transit && input?.gap));
			if (input?.artifact) {
				assert.equal(input.version, s.report);
				const transit = s.transit;
				if (transit) {
					assert(await s.db.begin((tx) => approvedTransit(tx, transit)));
					assert.equal(input.artifact, transit.finding);
				} else
					assert.equal(
						createHash("sha256")
							.update(input.version + input.artifact)
							.digest("hex"),
						s.change.id,
					);
				await s.db`insert into travel_observation values(${d.id},${task},${s.report},${message.id})`;
			}
			return yield* model.stream(c, d);
		},
	};
}
