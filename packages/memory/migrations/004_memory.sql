-- PA-06 / PA-14. Only current records retain text. Corrections replace a
-- revision and erase its derivatives in the same transaction.
create table memory_record (
    revision uuid primary key default gen_random_uuid(),
    supersedes uuid,
    parent uuid references memory_record on delete cascade,
    person_id identity_key not null,
    workspace_id identity_key not null,
    goal_id identity_key not null,
    source_id identity_key,
    execution_id uuid not null,
    collection text not null check (collection in ('session','private','project','shared')),
    session_id text references "session"(id) on delete cascade,
    original uuid references workspace_publication,
    share_id uuid references workspace_share,
    subject identity_key not null,
    assertion identity_key not null,
    confidence double precision check (confidence between 0 and 1),
    observed_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null check (isfinite(expires_at)),
    foreign key (person_id,workspace_id,goal_id) references identity_goal on delete cascade,
    foreign key (person_id,workspace_id,goal_id,source_id) references identity_source on delete cascade,
    check ((collection in ('project','shared')) = (original is not null)),
    check ((collection = 'shared') = (share_id is not null)),
    check (collection <> 'shared' or source_id is null),
    check (collection = 'session' or session_id is null)
);
create index memory_scope on memory_record(workspace_id,goal_id,person_id);
create index memory_lineage on memory_record(parent);
