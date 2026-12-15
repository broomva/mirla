-- PA-08 / PA-16. The goal row is the serialization point for one mandate.
create table commitment_goal (
    id uuid primary key default gen_random_uuid(),
    person_id text not null,
    workspace_id text not null,
    goal_id text not null,
    unique (person_id, workspace_id, goal_id),
    revision int not null default 1,
    status text not null default 'active' check (status in ('active','paused','complete','cancelled')),
    mandate jsonb not null,
    deadline timestamptz not null,
    resource text not null check (resource in
        ('tokens','providerMicros','toolCalls','runtimeMs','storageBytes','externalMicros')),
    ceiling bigint not null check (ceiling between 1 and 9007199254740991)
);

create table commitment_revision (
    goal uuid references commitment_goal,
    revision int,
    author text not null,
    channel text not null,
    status text not null,
    mandate jsonb not null,
    deadline timestamptz not null,
    primary key (goal,revision)
);

create table commitment_task (
    id uuid primary key default gen_random_uuid(),
    goal uuid not null references commitment_goal,
    parent uuid references commitment_task,
    revision int not null default 1,
    assignment jsonb not null,
    share bigint not null check (share between 1 and 9007199254740991),
    checkpoint jsonb,
    state text not null default 'ready' check (state in ('ready','waiting','complete','cancelled')),
    wake_at timestamptz,
    reason text not null,
    fence uuid,
    execution uuid,
    lease_end timestamptz
);
create unique index commitment_root on commitment_task(goal) where parent is null;
create index commitment_children on commitment_task(goal,state);

create table commitment_effect (
    operation_id text primary key references billing_receipts,
    task uuid not null references commitment_task,
    revision int not null,
    capability text not null,
    evidence text
);
create index commitment_operations on commitment_effect(task);

-- Immutable artifact references. A conflicting proposal never moves the head.
create table commitment_artifact (
    version uuid primary key default gen_random_uuid(),
    goal uuid not null references commitment_goal,
    resource text not null,
    base uuid,
    artifact text not null,
    current boolean not null,
    conflict boolean not null
);
create unique index commitment_head on commitment_artifact(goal,resource) where current;

create table commitment_event (
    task uuid references commitment_task,
    event_id text,
    revision int not null,
    observed_by uuid,
    processed boolean not null default false,
    primary key (task,revision,event_id)
);
