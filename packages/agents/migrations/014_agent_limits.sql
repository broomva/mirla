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

-- A cancelled branch has no result, but its parent still needs the same
-- durable signal as a declined branch. Lock even a ready parent so a
-- concurrent checkpoint cannot sleep between checking and enqueuing.
create or replace function signal_cancelled_branch(child commitment_task) returns void
language plpgsql as $$
begin
    if child.parent is null then return; end if;
    perform 1 from commitment_task where id=child.parent and revision=child.revision
        -- Serialize checkpoints while allowing a sibling insert's foreign key lock.
        and state in ('ready','waiting') for no key update;
    if not found then return; end if;
    insert into commitment_event(task,revision,event_id)
        values(child.parent,child.revision,'child/'||child.id) on conflict do nothing;
    update commitment_task set state='ready',reason='child/'||child.id,wake_at=null
        where id=child.parent and state='waiting';
end $$;

-- Historical workers have no verifiable handoff. Preserve costs and
-- checkpoints, but fence legacy leases and require fresh delegation.
do $$
declare affected commitment_task;
begin
    for affected in
        with migrated as (
            insert into agent_task(task,agent_id,root_id)
            select t.id,r.original_id,r.original_id from commitment_task t
            join commitment_goal g on g.id=t.goal join agent_roster r using(person_id)
            on conflict do nothing returning task,agent_id
        )
        update commitment_task set execution=null,fence=null,lease_end=null,
            state=case when parent is null then state else 'cancelled' end,
            wake_at=case when parent is null then wake_at end,
            checkpoint=case when parent is null and checkpoint is not null
                then checkpoint || jsonb_build_object('legacyAgentId',m.agent_id)
                else checkpoint end
        from migrated m where id=m.task and state in ('ready','waiting')
        returning commitment_task.*
    loop
        perform signal_cancelled_branch(affected);
    end loop;
end $$;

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

-- A person can retire the original agent between 011 and 014. Use the
-- same terminal transition during upgrade and later owner retirement.
create or replace function cancel_retired_roots(actor uuid, origin text) returns void
language plpgsql as $$
declare g commitment_goal;
begin
    for g in
        select goal.* from commitment_goal goal join commitment_task t on t.goal=goal.id
        join agent_task a on a.task=t.id join agent_identity i on i.agent_id=a.agent_id
        where t.parent is null and i.agent_id=actor and i.person_id=goal.person_id
            and i.state='retired' and goal.status in ('active','paused')
        order by goal.workspace_id,goal.id for update of goal
    loop
        update commitment_goal set status='cancelled',revision=revision+1 where id=g.id;
        insert into commitment_revision values
            (g.id,g.revision+1,g.person_id,origin,'cancelled',g.mandate,g.deadline);
        update commitment_task set state='cancelled',reason='agent retired',wake_at=null,
            execution=null,lease_end=null,fence=null,revision=revision+1
            where goal=g.id and parent is null;
        if to_regclass('personal_commitment') is not null then
            update personal_commitment set state='cancelled',next_at=null
                where task in (select id from commitment_task where goal=g.id)
                and state in ('active','paused');
        end if;
        -- Match Billing.cancel and its person-before-workspace lock order.
        insert into billing_accounts values ('person',g.person_id) on conflict do nothing;
        perform 1 from billing_accounts where kind='person' and owner_id=g.person_id for update;
        insert into billing_accounts values ('workspace',g.workspace_id) on conflict do nothing;
        perform 1 from billing_accounts where kind='workspace' and owner_id=g.workspace_id for update;
        insert into billing_cancellations values (g.person_id,g.workspace_id,g.goal_id) on conflict do nothing;
        update billing_receipts set state=case state when 'pool' then 'closed'
            when 'started' then 'pending' else 'cancelled' end
            where person_id=g.person_id and workspace_id=g.workspace_id and goal_id=g.goal_id
            and state in ('pool','reserved','started');
        perform pg_notify('commitment_stop',g.id::text);
    end loop;
end $$;

do $$
begin
    perform cancel_retired_roots(agent_id,'migration') from agent_identity where state='retired';
end $$;

create or replace function fence_agent_tasks() returns trigger language plpgsql as $$
declare affected commitment_task;
begin
    for affected in
        update commitment_task t set execution=null,fence=null,lease_end=null,
            wake_at=case when parent is null then t.wake_at end,
            state=case when parent is null then t.state else 'cancelled' end,
            reason=case when parent is null then t.reason else 'assignment changed' end
        from agent_task a where a.task=t.id and old.agent_id in (a.agent_id,a.root_id)
            and t.state in ('ready','waiting') returning t.*
    loop
        perform signal_cancelled_branch(affected);
        perform pg_notify('commitment_stop',affected.goal::text);
    end loop;
    if new.state='retired' then
        perform cancel_retired_roots(new.agent_id,'web');
    end if;
    return new;
end $$;
create or replace trigger fence_tasks after update on agent_identity
    for each row execute function fence_agent_tasks();
