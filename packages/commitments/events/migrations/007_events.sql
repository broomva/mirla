-- PA-08/09/17. A subscription fixes its own grant ceiling and starting cursor.
create table personal_commitment (
    id uuid primary key default gen_random_uuid(),
    person_id text not null,
    workspace_id text not null,
    goal_id text not null,
    source text not null,
    grant_revision text not null,
    booking text not null,
    original_booking jsonb not null,
    unique(person_id,workspace_id,goal_id,source,booking),
    task uuid references commitment_task,
    revision int,
    reason text not null,
    kind text not null check(kind in ('watch','discovery','once','weekly')),
    resource text,
    cursor int not null,
    next_at timestamptz,
    weekly jsonb,
    expires_at timestamptz not null,
    state text not null default 'active' check(state in ('active','paused','cancelled','spent')),
    check((kind='discovery') = (task is null)),
    check((kind in ('watch','discovery')) = (resource is not null))
);
create index personal_due on personal_commitment(next_at) where state='active';

create table personal_batch (
    id uuid primary key default gen_random_uuid(),
    subscription uuid not null references personal_commitment,
    due_at timestamptz,
    prior_reason text,
    prior_wake timestamptz,
    root uuid references personal_batch,
    claimed boolean not null default false
);
create index personal_batches on personal_batch(subscription);
create index personal_descendants on personal_batch(root);

-- Store immutable signed metadata only. No raw file contents or credentials.
create table personal_change (
    person_id text,
    workspace_id text,
    goal_id text,
    source text,
    grant_revision text not null,
    event_id text,
    resource text not null,
    version int not null check(version > 0),
    occurred_at timestamptz not null,
    parent uuid references personal_batch,
    primary key(person_id,workspace_id,goal_id,source,grant_revision,event_id),
    unique(person_id,workspace_id,goal_id,source,grant_revision,resource,version)
);
create table personal_evidence (
    subscription uuid references personal_commitment,
    version int,
    batch uuid not null references personal_batch,
    primary key(subscription,version)
);
create index personal_evidence_batch on personal_evidence(batch, version);
