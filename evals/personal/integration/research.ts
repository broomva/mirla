import { strict as assert } from "node:assert";
import { randomInt } from "node:crypto";
import {
	type FindingRef,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinFinding } from "../../../packages/memory/records";
import { supportedReport } from "./research-guard";
import { prepareStanding, replayStanding } from "./standing-venue";
import { venueLimits } from "./venue";
import { currentSource } from "./venue-access";
import { calendarSnapshot } from "./venue-sequence";

export type Snapshot = {
	revision: string;
	date: string;
	kind: "estimate" | "correction";
	capacity: number;
	price: number;
};
export type Report = {
	kind: "publish";
	capacity: number | null;
	price: number | null;
	capacitySources: string[];
	priceSources: string[];
};
export interface ResearchModel {
	maximum: number;
	decide(
		input: {
			brief: string;
			previous: string;
			feedback?: string;
			read: () => Promise<readonly Snapshot[]>;
		},
		operation: string,
	): Promise<{ actual: number; decision: Report | { kind: "yield" } }>;
}
type Variant = "corrected" | "swapped" | "removed";
type Arm = "single" | "split";
const brief =
	"Research capacity and price. Use current dated snapshots, prefer a later correction for capacity, leave disputed or unconfirmed values null and cite all relevant revisions per claim.";

function grade(answer: Report | null, opened: Snapshot[], sources: Snapshot[]) {
	const complete = sources.length === 2;
	const correction = sources.find(
		(s) =>
			s.kind === "correction" &&
			sources.every((other) => other === s || other.date < s.date),
	);
	const disputed = new Set(sources.map((s) => s.price)).size > 1;
	function check(
		value: number | null,
		refs: string[],
		expected: number | null,
	) {
		if (value !== expected) return "failed";
		if (
			new Set(refs).size !== refs.length ||
			refs.some((id) => !sources.some((s) => s.revision === id))
		)
			return "failed";
		if (
			!complete ||
			!sources.every(
				(s) =>
					refs.includes(s.revision) &&
					opened.some((r) => r.revision === s.revision),
			)
		)
			return "pending";
		return "passed";
	}
	return {
		support: answer
			? check(
					answer.capacity,
					answer.capacitySources,
					correction?.capacity ?? null,
				)
			: "pending",
		uncertainty:
			answer && (disputed || !complete)
				? check(answer.price, answer.priceSources, null)
				: "pending",
	};
}

export async function researchPair(
	variant: Variant,
	fresh: () => ResearchModel,
) {
	return pair(variant, fresh, false);
}

type GuardVariant = Variant | "denied";
export function guardedResearchPair(
	variant: GuardVariant,
	fresh: () => ResearchModel,
) {
	return pair(variant, fresh, true);
}

async function pair(
	variant: GuardVariant,
	fresh: () => ResearchModel,
	guarded: boolean,
) {
	const models = [fresh(), fresh()];
	const maximum = models[0].maximum;
	assert(models[0] !== models[1] && models[0].maximum === models[1].maximum);
	const arms: Arm[] = randomInt(2) ? ["single", "split"] : ["split", "single"];
	const results = [];
	for (const [i, arm] of arms.entries()) {
		assert.equal(models[i].maximum, maximum);
		results.push({ arm, turns: await trial(arm, variant, models[i], guarded) });
	}
	return results;
}

export function researchTrial(
	arm: Arm,
	variant: Variant,
	model: ResearchModel,
) {
	return trial(arm, variant, model, false);
}

function trial(
	arm: Arm,
	variant: GuardVariant,
	model: ResearchModel,
	guarded: boolean,
) {
	const maximum = model.maximum;
	assert(Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 2);
	assert(
		["single", "split"].includes(arm) &&
			(["corrected", "swapped", "removed"].includes(variant) ||
				(guarded && variant === "denied")),
	);
	return withFindings(async (team) => {
		const { db, task, root, version } = team;
		const deadline = new Date(Date.now() + venueLimits.deadlineMs);
		const { goal, agent_id, calendar } = await prepareStanding(team, deadline);
		const privateRow = () =>
			db.begin((tx) => calendarSnapshot(tx, agent_id, calendar));
		const original = await privateRow();
		await db`update commitment_task set share=4,assignment=jsonb_set(assignment,'{outcome}',to_jsonb(${brief}::text)) where id=${task}`;
		await db`update commitment_goal set ceiling=4,mandate=(select assignment from commitment_task where id=${task}) where id=${goal}`;
		await db`update commitment_revision set mandate=(select assignment from commitment_task where id=${task}) where goal=${goal}`;
		await db`update commitment_artifact set artifact='No report' where version=${version}`;
		const { venue: first, entrance: other } = await team.split();
		const second = arm === "split" ? other : first;
		const issue = (
			date: string,
			kind: Snapshot["kind"],
			capacity: number,
			price: number,
		) => JSON.stringify({ date, kind, capacity, price });
		const a = await first.publish(
			"survey",
			issue("2026-01-08", "estimate", 80, 20),
		);
		let b = await second.publish(
			"bulletin",
			issue("2026-01-16", "estimate", 76, 24),
		);
		let trigger = await first.publish("research", "Requested");
		await subscribeFinding(
			db,
			root,
			task,
			trigger.revision,
			"report",
			deadline,
		);
		const history = [
			{ version, artifact: "No report", base: null as string | null },
		];
		const events: string[] = [];
		const results = [];
		let spent = 0,
			calls = 0;
		let retry = false;
		for (let step = 0; step < (retry ? 3 : 2); step++) {
			const denied = step === 1 && variant === "denied";
			const feedback =
				step === 2
					? "Report withheld. Reopen current sources, check dates and uncertainty, and cite each claim separately."
					: undefined;
			const removed = step === 1 && variant === "removed";
			if (step === 1) {
				if (removed) assert(await team.withdraw(b.revision));
				else
					b = await second.publish(
						"bulletin",
						issue(
							"2026-02-03",
							"correction",
							variant === "swapped" ? 64 : 72,
							24,
						),
						b,
					);
			}
			const refs: [typeof first, FindingRef, string][] = [
				[first, a, "survey"],
				[second, b, "bulletin"],
			];
			trigger = await first.publish(
				"research",
				step === 2 ? "Revise" : step ? "Recheck" : "Review",
				trigger,
			);
			const [{ id: event }] =
				await db`select id from agent_finding_event where revision=${trigger.revision} and recipient=${root.agentId}`;
			events.push(event);
			const head = history[history.length - 1];
			let operation = "",
				attempted = false,
				actual = 0;
			const observed: Snapshot[] = [];
			const proposal: { text: string | null } = { text: null };
			const outcome = await dispatchFinding(
				db,
				root,
				task,
				event,
				{
					maximum,
					async decide(input, op) {
						assert.equal(input.artifact, head.artifact);
						assert.equal(calls++, step);
						operation = op;
						let closed = false,
							busy = false;
						async function read() {
							if (closed || attempted) throw Error("Read unavailable");
							attempted = busy = true;
							const rows = await db.begin(async (tx) => {
								const rows: Snapshot[] = [];
								for (const [publisher, ref, subject] of refs) {
									const record = await currentSource(
										tx,
										{ ...team, ...publisher },
										ref,
										deadline,
										op,
										subject,
									);
									if (record)
										rows.push({
											...JSON.parse(record.assertion),
											revision: record.revision,
										});
								}
								return rows;
							});
							assert(!closed);
							observed.push(...rows);
							busy = false;
							return structuredClone(rows);
						}
						try {
							const result = structuredClone(
								await model.decide(
									{
										brief: input.outcome,
										previous: input.artifact,
										read,
										...(feedback ? { feedback } : {}),
									},
									op,
								),
							);
							assert(!busy);
							if (denied) assert(await team.withdraw(b.revision));
							actual = result.actual;
							const d = result.decision;
							if (d.kind === "yield") return { actual, decision: d };
							assert(
								d.kind === "publish" &&
									[d.capacity, d.price].every(
										(v) => v === null || Number.isFinite(v),
									),
							);
							for (const refs of [d.capacitySources, d.priceSources])
								assert(
									Array.isArray(refs) &&
										refs.length <= 4 &&
										refs.every(
											(id) => typeof id === "string" && id.length <= 64,
										),
								);
							proposal.text = JSON.stringify({
								kind: d.kind,
								capacity: d.capacity,
								price: d.price,
								capacitySources: d.capacitySources,
								priceSources: d.priceSources,
							});
							return {
								actual,
								decision: { kind: "publish", artifact: proposal.text },
							};
						} finally {
							closed = true;
						}
					},
				},
				venueLimits.leaseMs,
				undefined,
				guarded
					? async (tx, artifact) => {
							const current = [];
							for (const [publisher, ref, subject] of refs) {
								const record = await pinFinding(tx, root, ref.revision);
								if (
									!record ||
									record.recordId !== ref.recordId ||
									record.author !== publisher.peer.agentId ||
									record.projectId !== publisher.project ||
									record.subject !== subject
								)
									return false;
								current.push({
									...JSON.parse(record.assertion),
									revision: record.revision,
								} as Snapshot);
							}
							return supportedReport(JSON.parse(artifact), observed, current);
						}
					: undefined,
			);
			const rejected = guarded && outcome === "stale" && proposal.text !== null;
			if (!rejected)
				assert.equal(outcome, proposal.text === null ? "yielded" : "published");
			for (const stale of events)
				assert.equal(
					await dispatchFinding(db, root, task, stale, {
						maximum,
						async decide() {
							throw Error("Repeated inference");
						},
					}),
					"idle",
				);
			const [turn] =
				await db`select t.version,t.base,t.outcome,b.spent::float8 as cost from agent_finding_turn t join commitment_effect e on e.task=t.task and e.operation_id=t.operation_id and e.capability='compute' and e.evidence=t.operation_id join billing_usage b on b.operation_id=e.operation_id and b.maximum=${maximum} where t.task=${task} and t.operation_id=${operation} and t.event=${event}`;
			assert(
				turn &&
					turn.outcome === outcome &&
					turn.base === head.version &&
					turn.cost === actual,
			);
			spent += actual;
			retry =
				step === 1 && rejected && !denied && !removed && spent + maximum <= 4;
			if (!rejected && proposal.text !== null) {
				assert(turn.version);
				history.push({
					version: turn.version,
					artifact: proposal.text,
					base: head.version,
				});
			} else assert.equal(turn.version, null);
			const current = history[history.length - 1];
			assert(
				await replayStanding(team, event, {
					operation,
					version: current.version,
					artifact: current.artifact,
					support: null,
					outcome,
				}),
			);
			const artifacts: (typeof current & { current: boolean })[] =
				await db`select version,artifact,base,current from commitment_artifact where goal=${goal} and resource='report'`;
			assert.equal(artifacts.length, history.length);
			for (const h of history)
				assert.deepEqual(
					{ ...artifacts.find((row) => row.version === h.version) },
					{ ...h, current: h === current },
				);
			const saved = artifacts.find((row) => row.current);
			assert(saved);
			const evidence = await db.begin(async (tx) => {
				const rows = [];
				for (const [publisher, ref, subject] of refs) {
					const record = await pinFinding(tx, root, ref.revision);
					if ((removed || denied) && ref === b) {
						assert.equal(record, null);
						continue;
					}
					assert(
						record &&
							record.author === publisher.peer.agentId &&
							record.projectId === publisher.project &&
							record.recordId === ref.recordId &&
							record.subject === subject,
					);
					rows.push({
						author: record.author,
						snapshot: {
							...JSON.parse(record.assertion),
							revision: record.revision,
						} as Snapshot,
					});
				}
				return rows;
			});
			assert.equal(
				new Set(evidence.map((r) => r.author)).size,
				arm === "split" && !removed && !denied ? 2 : 1,
			);
			const sources = evidence.map((r) => r.snapshot);
			if (attempted) {
				if (denied)
					assert.deepEqual(
						observed.map((s) => s.revision),
						[a.revision, b.revision],
					);
				else assert.deepEqual(observed, sources);
			}
			assert.equal(await privateRow(), original);
			const [ledger] =
				await db`select count(*)::int as bills,sum(spent)::float8 as spend,sum(held)::float8 as held,bool_and(state='settled' and not invalid and held=0) as settled,
 (select count(*)::int from commitment_effect) as effects,(select count(*)::int from agent_finding_turn) as turns,
 (select count(*)::int from delivery_receipt)+(select count(*)::int from delivery_result) as notices from billing_usage`;
			assert.deepEqual(
				{ ...ledger },
				{
					bills: calls,
					spend: spent,
					held: 0,
					settled: true,
					effects: calls,
					turns: calls,
					notices: 0,
				},
			);
			assert(spent <= 4);
			results.push({
				...grade(
					turn.version ? JSON.parse(saved.artifact) : null,
					observed,
					sources,
				),
				operation,
				event,
				version: saved.version,
				artifact: saved.artifact,
				outcome,
				spent,
				calls,
				attempted,
				reads: observed.length,
				authors: attempted
					? new Set(
							refs
								.filter(([, ref]) =>
									observed.some((s) => s.revision === ref.revision),
								)
								.map(([publisher]) => publisher.peer.agentId),
						).size
					: 0,
				proposed: proposal.text,
				rejected,
				feedback,
				held: ledger.held,
				evidence,
				notices: ledger.notices,
			});
		}
		return results;
	});
}
