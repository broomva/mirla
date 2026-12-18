import type { SQL, TransactionSQL } from "bun";

// Local to this disposable watch. A checkpoint consumes the event before
// Goals.start reserves publication. Record both transitions with their writes.
export async function fundingJournal(db: SQL) {
	// Steering moves inbox rows to a new revision. Keep this snapshot independent
	// and require the original revision and observed fence again on recovery.
	await db`create table alert_turn (
 fence uuid primary key, task uuid not null, revision int not null,
 wake text not null, original text not null, batch uuid not null references personal_batch,
 change_id text not null, stage text not null default 'observed' check(stage in ('observed','budget','publish')),
 requeued boolean not null default false)`;
	await db`create function observe_alert() returns trigger language plpgsql as $$
begin
 insert into alert_turn(fence,task,revision,wake,original,batch,change_id)
 select new.observed_by,new.task,new.revision,new.event_id,coalesce(previous.original,new.event_id),b.id,c.event_id
 from personal_commitment s join personal_evidence e on e.subscription=s.id
 join personal_batch b on b.id=e.batch and b.subscription=s.id
 join personal_change c on c.resource=s.resource and c.version=e.version
 and c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision
 left join alert_resume r on 'resume/'||r.operation_id=new.event_id and r.change_id=c.event_id
 left join alert_turn previous on 'fund/'||previous.fence::text=new.event_id
 and previous.requeued and previous.stage='budget' and previous.change_id=c.event_id
 where s.task=new.task and s.revision=new.revision
 and (b.id::text=new.event_id or b.id=r.batch or b.id=previous.batch);
 return new;
end $$`;
	await db`create trigger observe_alert after update of processed on commitment_event
 for each row when(new.processed and not old.processed) execute function observe_alert()`;
	await db`create function mark_alert_turn() returns trigger language plpgsql as $$
begin
 if tg_table_name='commitment_effect' then
  update alert_turn set stage='publish' where fence=(select fence from commitment_task where id=new.task);
 else
  update alert_turn set stage='budget' where fence=old.fence and stage='observed';
 end if;
 return new;
end $$`;
	await db`create trigger reserve_alert after insert on commitment_effect
 for each row when(new.capability='publish') execute function mark_alert_turn()`;
	await db`create trigger stop_alert after update of fence on commitment_task
 for each row when(old.fence is not null and new.fence is null and new.reason='budget'
 and new.state='waiting') execute function mark_alert_turn()`;
}

export async function fundingProof(
	tx: TransactionSQL,
	watch: string,
	request: { change: string } | { wake: string },
) {
	const [row] =
		await tx`select a.*, 'fund/'||a.fence::text as retry from alert_turn a
 join commitment_event ev on ev.task=a.task and ev.revision=a.revision and ev.event_id=a.wake
 and ev.observed_by=a.fence and ev.processed
 join personal_batch b on b.id=a.batch join personal_commitment s on s.id=b.subscription
 join personal_evidence e on e.batch=b.id and e.subscription=s.id
 join personal_change c on c.resource=s.resource and c.version=e.version and c.event_id=a.change_id
 and c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision
 join commitment_task t on t.id=a.task join commitment_goal g on g.id=t.goal
 where a.stage='budget' and s.resource=${watch} and s.task=a.task
 and s.revision=a.revision and g.revision=a.revision and g.status='active'
 and s.state='active' and s.expires_at>clock_timestamp()
 and not exists(select from alert_publication p where p.watch=s.resource and p.change_id=a.change_id and p.version is not null)
 and not exists(select from commitment_artifact x where x.goal=g.id and x.resource='alert/'||(a.change_id::jsonb->>0))
 and ${"change" in request ? tx`not a.requeued and a.change_id=${request.change}` : tx`a.requeued and 'fund/'||a.fence::text=${request.wake}`}
 for share of a,ev,b,s,e,c`;
	return row;
}

export async function fundingPending(db: SQL, watch: string) {
	const [blocked] = await db`select from commitment_event ev
 left join alert_turn a on a.fence=ev.observed_by and a.wake=ev.event_id
 where ev.processed and (a.fence is null or (a.stage='budget'
 and not exists(select from alert_publication p join commitment_artifact n on n.version=p.version
 where p.watch=${watch} and p.change_id=a.change_id and n.current and not n.conflict
 and n.resource='alert/'||(a.change_id::jsonb->>0)
 and p.digest=encode(sha256(convert_to(n.artifact,'UTF8')),'hex')))) limit 1`;
	return !!blocked;
}
