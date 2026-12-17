-- A single approval authorizes publication of one project assertion to one
-- reader. Never copy the assertion or raw file into the grant or its receipt.
create table if not exists memory_disclosure (
    grant_id uuid primary key default gen_random_uuid(),
    person_id identity_key not null,
    workspace_id identity_key not null,
    goal_id identity_key not null,
    authority text not null,
    author uuid not null,
    author_revision uuid not null,
    reader uuid not null,
    reader_revision uuid not null,
    project_id uuid not null references workspace_project,
    summary uuid references memory_record(revision) on delete set null,
    record_id uuid not null,
    base uuid references memory_disclosure,
    dependency uuid references memory_disclosure,
    approved_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null check (isfinite(expires_at)),
    withdrawn_at timestamptz,
    request_id uuid,
    published_at timestamptz,
    current boolean not null default false,
    check (author <> reader),
    check ((published_at is null) = (request_id is null)),
    check (not current or published_at is not null),
    foreign key (person_id,workspace_id,goal_id) references identity_goal on delete cascade,
    foreign key (person_id,author) references agent_identity(person_id,agent_id),
    foreign key (person_id,reader) references agent_identity(person_id,agent_id),
    unique(person_id,workspace_id,goal_id,author,request_id)
);
create unique index if not exists memory_current_disclosure
    on memory_disclosure(record_id) where current;
create index if not exists memory_named_reader
    on memory_disclosure(person_id,workspace_id,goal_id,reader,project_id) where current;
