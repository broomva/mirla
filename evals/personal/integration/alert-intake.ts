import type { SQL, TransactionSQL } from "bun";
import type { Execution } from "../../../packages/identity";

// In this disposable database, retain the first settlement independently of
// later edits to the reader ledger. No payload, token or signature is copied.
export async function journal(db: SQL) {
	await db`create table alert_settlement (like provider_alert_event including all)`;
	await db`create function capture_settlement() returns trigger language plpgsql as $$
begin
insert into alert_settlement select new.*;
return new;
end $$`;
	await db`create trigger settled after update on provider_alert_event
for each row when(old.outcome='pending' and new.outcome<>'pending')
execute function capture_settlement()`;
}

type Receipt = {
	eventId: string;
	cursor: number;
	revision: string;
	receipt: string;
};
export type Allowance = Receipt & { version: number };
export function typedId(a: Receipt) {
	return JSON.stringify([a.eventId, a.cursor, a.revision, a.receipt]);
}

export function intakeState(
	db: SQL,
	source: Execution,
	resource: string,
	scope: string,
	origin: string,
	grant: string,
) {
	async function inspect(
		mode: "accept" | "dispatch",
	): Promise<Allowance | "invalid" | null> {
		// One dedicated grant per database. Reject incomplete or altered history.
		const rows =
			await db`select s.position::text as cursor,s.event_id as "eventId",s.revision,s.receipt,s.outcome,
 (s.origin=${origin} and s.grant_id=${grant} and s.scope=${scope}
 and to_jsonb(s)=to_jsonb(p)) as intact
 from alert_settlement s full join provider_alert_event p using(origin,grant_id,position)
 where ${mode === "dispatch"} or p.outcome is distinct from 'pending' or s.position is not null order by s.position`;
		const allowed: Allowance[] = [];
		let position = 0;
		for (const row of rows) {
			if (!row.intact || Number(row.cursor) !== ++position) return "invalid";
			if (row.outcome === "allowed")
				allowed.push({ ...row, cursor: position, version: allowed.length + 1 });
		}
		if (!allowed.length) return null;
		const changes =
			await db`select c.event_id,c.version from personal_change c where c.resource=${resource}
 and c.person_id=${source.personId} and c.workspace_id=${source.workspaceId}
 and c.goal_id=${source.goalId} and c.source='alerts' and c.grant_revision=${source.grantRevision}
 order by c.version`;
		for (const [i, row] of changes.entries()) {
			if (
				!allowed[i] ||
				row.version !== i + 1 ||
				row.event_id !== typedId(allowed[i])
			)
				return "invalid";
		}
		return allowed[changes.length] ?? null;
	}
	async function confirmed(
		tx: TransactionSQL,
		a: Receipt,
		currentReceipt?: string,
	) {
		if (currentReceipt !== undefined) {
			const [live] =
				await tx`select from alert_broker where id=${currentReceipt} and operation='connector.read' and outcome='completed' for share`;
			if (!live) return false;
		}
		const [match] = await tx`select from provider_alert_event p
 join alert_settlement s using(origin,grant_id,position)
 join alert_broker b on b.id=p.receipt and b.operation='connector.read' and b.outcome='completed'
 where p.origin=${origin} and p.grant_id=${grant} and p.scope=${scope}
 and p.event_id=${a.eventId} and p.position=${a.cursor} and p.revision=${a.revision}
 and p.receipt=${a.receipt} and p.outcome='allowed' and to_jsonb(p)=to_jsonb(s) for share`;
		return !!match;
	}
	return { inspect, confirmed };
}
