import assert from "node:assert/strict";
import type { SQL, TransactionSQL } from "bun";
import { joined } from "../../../apps/worker/tools";
import { type Change, Events } from "../../../packages/commitments/events";
import { pin } from "../../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { EveModel } from "../../../packages/runtime";
import { admitLocalSource } from "./local-source";

export type Trial = "move" | "remove" | "swap" | "stale";
export const choiceBrief =
	"Check transit availability before saving. The calendar change is the last event. An approved transit finding names the closed service in closed. A missing closure value means unknown. You may wait, read with transit.read {} or ask a verifier if available. Share only the report reference. Cite the read ID or reopened completion ID as completion in publish";

export async function prepareTransit(
	db: SQL,
	root: Execution,
	goal: string,
	report: string,
	trial: Trial,
) {
	const { scope: grant } = await admitLocalSource(db, root, "transit");
	const secret = crypto.randomUUID();
	// Fixture-only source. Materialize a separate, approved projection before
	// the calendar event arrives. Neither worker has a raw-source tool.
	await db`create table travel_transit(version uuid primary key,closed text,private_note text)`;
	await db`insert into travel_transit values(${report},${trial === "remove" ? null : trial === "swap" ? "rail" : "direct"},${secret})`;
	const finding = await db.begin(async (tx) => {
		await pin(tx, grant);
		const [row] =
			await tx`insert into commitment_artifact(version,goal,resource,artifact,current,conflict)
 select version,${goal},'report',json_build_object('closed',closed)::text,true,false from travel_transit where version=${report} returning artifact`;
		return row.artifact as string;
	});
	await db`create table travel_turn(sequence bigserial primary key,operation text unique,appointment text,tools jsonb)`;
	return { grant, secret, finding, report };
}
export type Transit = Awaited<ReturnType<typeof prepareTransit>>;

// Check the final input after the worker and all receipt projections.
export function isolatedModel(model: EveModel, secret: string): EveModel {
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			assert(
				!JSON.stringify(c).includes(secret),
				"Private source reached a model",
			);
			return yield* model.stream(c, d);
		},
	};
}

export function appointmentModel(
	db: SQL,
	source: Execution,
	key: (e: Execution) => Uint8Array,
	batch: string,
	change: Change,
	appointment: string,
	model: EveModel,
): EveModel {
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			await d.guard(source);
			await db.begin(async (tx) => {
				const proof = await new Events(joined(tx), key).evidence(source, batch);
				assert.deepEqual([...proof.changes], [change]);
				await tx`insert into travel_turn(operation,appointment,tools) values(${d.id},${appointment},${tx.json(c.capabilities)})`;
			});
			return yield* model.stream(
				{ ...c, events: [...c.events, appointment] },
				d,
			);
		},
	};
}

export async function approvedTransit(tx: TransactionSQL, transit: Transit) {
	try {
		await pin(tx, transit.grant);
	} catch (error) {
		if (error instanceof ExecutionDenied) return false;
		throw error;
	}
	const [row] =
		await tx`select closed from travel_transit where version=${transit.report} for share`;
	return !!row && row.closed === JSON.parse(transit.finding).closed;
}

export async function available(
	tx: TransactionSQL,
	transit: Transit,
	legs: unknown,
) {
	if (!(await approvedTransit(tx, transit))) return false;
	const { closed } = JSON.parse(transit.finding);
	return !!closed && Array.isArray(legs) && !legs.includes(closed);
}
