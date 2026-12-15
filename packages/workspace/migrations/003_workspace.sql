-- PA-03, PA-05, PA-18. A project is private to one person and goal.
create table workspace_project (
    project_id uuid primary key default gen_random_uuid(),
    person_id text not null references "user"(id),
    workspace_id text not null references identity_workspace,
    goal_id text not null,
    name text not null,
    unique (person_id, workspace_id, goal_id, name)
);

-- A candidate is an immutable whole-file replacement, including its base.
create table workspace_revision (
    revision_id uuid primary key default gen_random_uuid(),
    project_id uuid not null references workspace_project,
    file_id uuid not null,
    base_id uuid,
    path text not null,
    content bytea not null,
    digest text generated always as (encode(sha256(content),'hex')) stored,
    provenance jsonb not null,
    execution_id uuid not null,
    staged_at timestamptz not null default clock_timestamp(),
    unique (project_id,file_id,revision_id),
    unique (project_id,file_id,revision_id,path),
    foreign key (project_id,file_id,base_id) references workspace_revision(project_id,file_id,revision_id)
);
create index workspace_candidates on workspace_revision(project_id, staged_at);

create table workspace_publication (
    revision_id uuid primary key references workspace_revision,
    checks text[] not null check (cardinality(checks)>0),
    published_at timestamptz not null default clock_timestamp()
);

create function workspace_immutable() returns trigger language plpgsql as $$
begin
    raise exception 'Immutable workspace record';
end $$;
create trigger immutable before update or delete on workspace_revision
    for each row execute function workspace_immutable();
create trigger immutable before update or delete on workspace_publication
    for each row execute function workspace_immutable();

create table workspace_head (
    project_id uuid not null,
    file_id uuid primary key,
    revision_id uuid not null references workspace_publication,
    path text not null,
    unique (project_id,path),
    foreign key (project_id,file_id,revision_id,path)
        references workspace_revision(project_id,file_id,revision_id,path)
);

create table workspace_share (
    share_id uuid primary key default gen_random_uuid(),
    revision_id uuid not null references workspace_publication,
    recipient text not null references "user"(id),
    created_at timestamptz not null default clock_timestamp(),
    revoked_at timestamptz
);
create unique index workspace_live_share on workspace_share(revision_id,recipient)
    where revoked_at is null;
