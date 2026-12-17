-- Authenticated local outbox, independent of delegated branch traffic.
create table if not exists agent_finding_event (
    id uuid primary key default gen_random_uuid(),
    schema_version integer not null default 1 check (schema_version=1),
    kind text not null default 'evidence.published' check (kind='evidence.published'),
    owner_id text not null,
    sender uuid not null,
    recipient uuid not null check (recipient<>sender),
    project uuid not null,
    correlation uuid not null,
    cause uuid,
    revision uuid unique not null references memory_disclosure on delete cascade,
    expires_at timestamptz not null
);
create or replace function agent_finding_published() returns trigger language plpgsql as $$
begin
    insert into agent_finding_event(owner_id,sender,recipient,project,correlation,cause,revision,expires_at)
    values(new.person_id,new.author,new.reader,new.project_id,new.record_id,new.base,new.grant_id,new.expires_at);
    return new;
end
$$;
create or replace trigger agent_finding_publication after update of published_at on memory_disclosure
    for each row when (old.published_at is null and new.published_at is not null)
    execute function agent_finding_published();

-- One dedicated root, one dependency and one local artifact per standing mandate.
create table if not exists agent_finding_subscription (
    task uuid references commitment_task,
    mandate integer,
    recipient uuid not null,
    agent_revision uuid not null,
    authority text not null,
    project uuid not null,
    record_id uuid not null,
    target text not null,
    expires_at timestamptz not null check (isfinite(expires_at)),
    subscribed_at timestamptz not null default clock_timestamp(),
    primary key(task,mandate)
);
create table if not exists agent_finding_turn (
    task uuid not null,
    mandate integer not null,
    event uuid references agent_finding_event on delete cascade,
    operation_id text unique not null references commitment_effect,
    fence uuid not null,
    base uuid not null references commitment_artifact,
    outcome text check (outcome in ('published','yielded','stale')),
    version uuid references commitment_artifact,
    check ((outcome is not distinct from 'published')=(version is not null)),
    primary key(task,event),
    foreign key(task,mandate) references agent_finding_subscription
);
