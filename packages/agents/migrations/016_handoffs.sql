-- Local, authenticated outbox. Only the service derives endpoints and lineage.
create table if not exists agent_event (
    id uuid primary key default gen_random_uuid(),
    sequence bigint generated always as identity,
    schema_version integer not null default 1 check (schema_version=1),
    owner_id text not null,
    sender uuid not null,
    recipient uuid not null,
    foreign key (owner_id,sender) references agent_identity(person_id,agent_id),
    foreign key (owner_id,recipient) references agent_identity(person_id,agent_id),
    branch uuid not null references agent_task,
    revision integer not null,
    correlation uuid not null references commitment_task,
    cause uuid references agent_event,
    kind text not null check (kind in ('delegation.requested','message.received',
        'evidence.published','approval.requested','work.completed','work.declined')),
    request_id text not null,
    request jsonb not null,
    expires_at timestamptz not null,
    check ((kind='delegation.requested')=(cause is null))
);
-- The requesting task owns the replay key. Siblings may share an agent.
alter table agent_event drop constraint if exists agent_event_correlation_sender_request_id_key;
create unique index if not exists agent_event_request_key on agent_event
    ((case when cause is null then correlation else branch end),sender,request_id);
-- Only a verified receiver close can publish a terminal message.
alter table agent_event add column if not exists finalized boolean not null default false;
create unique index if not exists agent_terminal on agent_event(branch)
    where kind in ('work.completed','work.declined');
create unique index if not exists agent_request_event on agent_event(branch)
    where cause is null;
create unique index if not exists agent_decision on agent_event(correlation,revision)
    where kind='approval.requested';

-- Only trusted intake can bind a reply to an explicitly addressed execution.
alter table delivery_policy add column if not exists reply_execution uuid;
alter table delivery_policy add column if not exists reply_fence uuid;
alter table delivery_policy add column if not exists proactive_agent uuid;
