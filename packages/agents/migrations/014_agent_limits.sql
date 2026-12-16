-- Apply atomically after 011, billing and goals. Keep attribution after
-- credential deletion so that a late receipt still consumes both limits.
create table if not exists agent_task (
    task uuid primary key references commitment_task,
    agent_id uuid not null references agent_identity,
    root_id uuid not null references agent_identity,
    sender uuid,
    receiver uuid,
    attempts integer not null default 0 check (attempts between 0 and 8),
    check ((sender is null) = (receiver is null))
);
create index if not exists agent_task_actor on agent_task(agent_id);
create index if not exists agent_task_root on agent_task(root_id);

-- Historical workers have no verifiable handoff. Preserve costs and
-- checkpoints, but fence legacy leases and require fresh delegation.
with migrated as (
    insert into agent_task(task,agent_id,root_id)
    select t.id,r.original_id,r.original_id from commitment_task t
    join commitment_goal g on g.id=t.goal join agent_roster r using(person_id)
    on conflict do nothing returning task
)
update commitment_task set execution=null,fence=null,lease_end=null,
    state=case when parent is null then state else 'cancelled' end,
    wake_at=case when parent is null then wake_at end
where id in (select task from migrated) and state in ('ready','waiting');

create table if not exists agent_limit (
    agent_id uuid references agent_identity,
    resource text,
    ceiling bigint not null check (ceiling between 0 and 9007199254740991),
    primary key(agent_id,resource)
);
-- Charge a worker to the root once. A distinct teammate also carries the
-- charge against its own limit across goals, leases and roster revisions.
create or replace view agent_balance as
select l.agent_id,l.resource,l.ceiling,
    (l.ceiling-coalesce(sum(coalesce(u.spent,u.held)),0))::float8 as available
from agent_limit l left join agent_task a on l.agent_id in (a.agent_id,a.root_id)
left join commitment_effect f on f.task=a.task
left join billing_usage u on u.operation_id=f.operation_id and u.resource=l.resource
group by l.agent_id,l.resource,l.ceiling;

create or replace function fence_agent_tasks() returns trigger language plpgsql as $$
declare affected uuid;
begin
    for affected in
        update commitment_task t set execution=null,fence=null,lease_end=null,wake_at=null,
            state=case when parent is null then t.state else 'cancelled' end,
            reason='assignment changed'
        from agent_task a where a.task=t.id and old.agent_id in (a.agent_id,a.root_id)
            and t.state in ('ready','waiting') returning t.goal
    loop
        perform pg_notify('commitment_stop',affected::text);
    end loop;
    return new;
end $$;
create or replace trigger fence_tasks after update on agent_identity
    for each row execute function fence_agent_tasks();
