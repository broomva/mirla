import type { SQL, TransactionSQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";

// A dedicated disposable database holds one watch. Only the local publish
// transaction can write a note. A missing note alone proves nothing.
export async function publicationJournal(db: SQL) {
	await db`create table alert_publication (
 operation_id text primary key references commitment_effect,
 watch text not null, change_id text not null, writer xid8 not null unique,
 version uuid unique, digest text,
 check ((version is null) = (digest is null)))`;
	await db`create table alert_resume (
 operation_id text primary key references commitment_effect,
 change_id text not null, batch uuid not null references personal_batch)`;
}

export async function trackPublication(
	db: SQL,
	tx: TransactionSQL,
	operation: string,
	watch: string,
	change: string,
) {
	const [row] = await tx`select pg_current_xact_id()::text as writer`;
	// Commit the attempt independently before any write, even if the writer dies.
	await db`insert into alert_publication(operation_id,watch,change_id,writer)
 values(${operation},${watch},${change},${row.writer}::xid8)`;
	return async (version: string, note: string) => {
		const [saved] = await tx`update alert_publication set version=${version},
 digest=encode(sha256(convert_to(${note},'UTF8')),'hex')
 where operation_id=${operation} and writer=pg_current_xact_id() returning version`;
		if (!saved) throw Error("Missing publication attempt");
	};
}

export async function publicationStatus(db: SQL, watch: string, idle = false) {
	const [effect] = await db`select f.operation_id,f.task,f.evidence,
 p.version, case when p.version is null then pg_xact_status(p.writer) end as outcome,
 a.version as saved
 from commitment_effect f join commitment_task t on t.id=f.task
 left join alert_publication p on p.operation_id=f.operation_id and p.watch=${watch}
 left join personal_change c on c.resource=p.watch and c.event_id=p.change_id
 left join commitment_artifact a on a.goal=t.goal and a.version=p.version and a.current and not a.conflict
 and a.resource='alert/' || (c.event_id::jsonb->>0)
 and p.digest=encode(sha256(convert_to(a.artifact,'UTF8')),'hex')
 where f.capability='publish' and (f.evidence is null or (${idle} and f.evidence=${JSON.stringify({ evidence: "rolled-back" })}
 and not exists(select from alert_publication x join commitment_artifact note on note.version=x.version
 where x.change_id=p.change_id and x.watch=p.watch and note.goal=t.goal and note.current and not note.conflict
 and note.resource='alert/'||(c.event_id::jsonb->>0)
 and x.digest=encode(sha256(convert_to(note.artifact,'UTF8')),'hex'))))
 order by f.evidence nulls first limit 1`;
	if (!effect) return null;
	if (effect.evidence) return "pending";
	const { operation_id: id, task, saved, outcome } = effect;
	if (!saved && outcome !== "aborted") return "pending";
	// Both outcomes consumed the single unit for a guarded publish attempt.
	const evidence = JSON.stringify(
		saved ? { artifact: saved, evidence: id } : { evidence: "rolled-back" },
	);
	const settled = await new Goals(db).recover(
		id,
		async () => ({ actual: 1, evidence }),
		task,
	);
	return saved && settled === evidence ? "waiting" : "pending";
}
