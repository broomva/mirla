-- PA-24 / PA-25. Apply after identity, in one migration transaction.
create table if not exists agent_identity (
    agent_id uuid primary key default gen_random_uuid(),
    person_id identity_key not null references identity_person on delete cascade,
    name identity_key not null check (length(name) <= 100),
    responsibility identity_key not null,
    initiative boolean not null default false,
    home_id uuid not null unique default gen_random_uuid(),
    state text not null default 'active' check (state in ('active','paused','retired')),
    revision uuid not null default gen_random_uuid(),
    unique (person_id,agent_id)
);
create or replace trigger rotate before insert or update on agent_identity
    for each row execute function identity_rotate();

-- A single non-null pointer avoids a gap during primary transfer.
create table if not exists agent_roster (
    person_id identity_key primary key references identity_person on delete cascade,
    primary_id uuid not null,
    original_id uuid not null,
    foreign key (person_id,original_id) references agent_identity(person_id,agent_id),
    capacity integer not null default 8 check (capacity > 0),
    revision uuid not null default gen_random_uuid(),
    foreign key (person_id,primary_id) references agent_identity(person_id,agent_id)
);
create or replace trigger rotate before insert or update on agent_roster
    for each row execute function identity_rotate();

create or replace function agent_enroll() returns trigger language plpgsql as $$
begin
    with created as (
        insert into agent_identity(person_id,name,responsibility,initiative) values(new.person_id,'Mirla','Personal assistant',new.initiative)
        returning person_id,agent_id
    )
    insert into agent_roster(person_id,primary_id,original_id) select person_id,agent_id,agent_id from created;
    return new;
end $$;
create or replace trigger enroll_agent after insert on identity_person
    for each row execute function agent_enroll();

-- The backfill alone uses deterministic IDs. Re-enrollment always starts fresh.
with created as (
    insert into agent_identity(person_id,agent_id,name,responsibility,initiative)
    select person_id, left(encode(sha256(convert_to('mirla:primary:' || person_id,'UTF8')),'hex'),32)::uuid, 'Mirla', 'Personal assistant', initiative
    from identity_person p where not exists (select from agent_roster r where r.person_id=p.person_id)
    returning person_id,agent_id
)
insert into agent_roster(person_id,primary_id,original_id) select person_id,agent_id,agent_id from created;

-- A server assignment never conveys creation rights by itself.
create table if not exists agent_assignment (
    execution_id uuid primary key references identity_execution on delete cascade,
    person_id identity_key not null,
    agent_id uuid not null,
    agent_revision uuid not null,
    grant_id uuid,
    responsibility identity_key,
    remaining integer not null default 0 check (remaining >= 0),
    expires_at timestamptz,
    check (remaining = 0 or (grant_id is not null and responsibility is not null and expires_at is not null and isfinite(expires_at))),
    foreign key (person_id,agent_id) references agent_identity(person_id,agent_id) on delete cascade
);

-- A null result records a proposal only. Retain receipts through retirement.
create table if not exists agent_request (
    person_id identity_key not null references identity_person on delete cascade,
    request_id identity_key not null,
    primary key (person_id,request_id),
    actor_id uuid,
    execution_id uuid,
    check ((actor_id is null) = (execution_id is null)),
    name identity_key not null check (length(name) <= 100),
    responsibility identity_key not null,
    proposal jsonb,
    digest text not null,
    grant_id uuid,
    recorded_at timestamptz not null default clock_timestamp(),
    result_id uuid,
    check ((actor_id is not null and result_id is not null) = (grant_id is not null)),
    check (result_id is not null or actor_id is not null),
    foreign key (person_id,actor_id) references agent_identity(person_id,agent_id),
    foreign key (person_id,result_id) references agent_identity(person_id,agent_id)
);
