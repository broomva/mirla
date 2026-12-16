-- The goal lock serializes private changes. Only opaque identifiers survive erasure.
create table skill_version (
    id uuid primary key default gen_random_uuid(),
    goal uuid not null references commitment_goal on delete cascade,
    topic text not null,
    kind text not null check (kind in ('skill','instruction')),
    subject text not null,
    pattern text not null,
    body text not null,
    required jsonb not null,
    confidence double precision not null check (confidence between 0 and 1),
    expires_at timestamptz not null,
    operation_id text unique not null references commitment_effect,
    baseline uuid,
    trials jsonb,
    promoted bigint,
    withdrawn boolean not null default false
);
create sequence skill_promotion;
create index skill_history on skill_version(goal,topic,promoted);
create table skill_support (
    version uuid references skill_version on delete cascade,
    revision uuid references memory_record on delete cascade,
    supports boolean not null,
    primary key (version,revision)
);
create index skill_source on skill_support(revision);

-- Losing even a counterexample invalidates the entire comparison.
create function skill_forget() returns trigger language plpgsql as $$
begin
    delete from skill_version where id=old.version;
    return old;
end $$;
create trigger forget_skill after delete on skill_support
    for each row execute function skill_forget();

create table skill_rejection (
    goal uuid references commitment_goal on delete cascade,
    topic text,
    primary key (goal,topic)
);
create table skill_use (
    goal uuid references commitment_goal on delete cascade,
    run uuid,
    topic text,
    version uuid not null,
    primary key (goal,run,topic)
);
