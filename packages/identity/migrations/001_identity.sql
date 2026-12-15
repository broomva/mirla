create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);

create table "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create index "session_userId_idx" on "session" ("userId");

create index "account_userId_idx" on "account" ("userId");

create index "verification_identifier_idx" on "verification" ("identifier");

-- PA-01 / PA-02. A new revision on every mutation also invalidates
-- grants when a setting changes back to its original value.
create domain identity_key as text check (value ~ '[^[:space:]]');
create function identity_rotate() returns trigger language plpgsql as $$
begin
    new.revision := gen_random_uuid();
    return new;
end $$;

create table identity_person (
    person_id identity_key primary key references "user"(id) on delete cascade,
    work boolean not null default false,
    notify boolean not null default false,
    initiative boolean not null default false,
    paused boolean not null default false,
    revision uuid not null default gen_random_uuid()
);
create table identity_workspace (
    workspace_id identity_key primary key,
    work boolean not null default false,
    notify boolean not null default false,
    initiative boolean not null default false,
    revision uuid not null default gen_random_uuid()
);
create table identity_member (
    person_id identity_key references identity_person on delete cascade,
    workspace_id identity_key references identity_workspace on delete cascade,
    role text not null check (role in ('viewer', 'editor', 'owner')),
    active boolean not null default true,
    revision uuid not null default gen_random_uuid(),
    primary key (person_id, workspace_id)
);
create table identity_goal (
    person_id identity_key,
    workspace_id identity_key,
    goal_id identity_key,
    work boolean not null default false,
    notify boolean not null default false,
    initiative boolean not null default false,
    state text not null default 'active' check (state in ('active','paused','revoked')),
    expires_at timestamptz not null constraint identity_goal_deadline check (
        expires_at >= timestamptz '0001-01-01 00:00:00+00'
        and expires_at < timestamptz '10000-01-01 00:00:00+00'
    ),
    revision uuid not null default gen_random_uuid(),
    primary key (person_id, workspace_id, goal_id),
    foreign key (person_id, workspace_id) references identity_member on delete cascade
);
create table identity_source (
    person_id identity_key,
    workspace_id identity_key,
    goal_id identity_key,
    source_id identity_key,
    active boolean not null default true,
    revision uuid not null default gen_random_uuid(),
    primary key (person_id, workspace_id, goal_id, source_id),
    foreign key (person_id, workspace_id, goal_id) references identity_goal on delete cascade
);

-- Keep consumed proof IDs after unlinking. A fresh proof is required to relink.
create table identity_link (
    link_id uuid primary key default gen_random_uuid(),
    person_id identity_key not null references "user"(id) on delete cascade,
    channel identity_key not null,
    subject identity_key not null,
    proof_id identity_key not null,
    revoked_at timestamptz,
    unique (channel, proof_id)
);
create unique index identity_current_link on identity_link(channel,subject)
    where revoked_at is null;

-- Proof consumption follows the verified account across enrollment changes.
-- Retire active bindings before dropping the enrollment that authorized them.
create function identity_end_enrollment() returns trigger language plpgsql as $$
begin
    update identity_link set revoked_at = clock_timestamp()
    where person_id = old.person_id and revoked_at is null;
    return old;
end $$;
create trigger end_enrollment before delete on identity_person
    for each row execute function identity_end_enrollment();

create table identity_execution (
    execution_id uuid primary key default gen_random_uuid(),
    person_id identity_key not null,
    workspace_id identity_key not null,
    goal_id identity_key not null,
    source_id identity_key,
    session_id text references "session"(id) on delete cascade,
    link_id uuid references identity_link on delete cascade,
    grant_revision identity_key not null,
    check (num_nonnulls(session_id, link_id) = 1),
    foreign key (person_id, workspace_id, goal_id) references identity_goal on delete cascade,
    foreign key (person_id, workspace_id, goal_id, source_id) references identity_source on delete cascade,
    check (execution_id::text <> person_id)
);

create index identity_execution_session on identity_execution(session_id);
create index identity_execution_link on identity_execution(link_id);
create index identity_execution_scope on identity_execution(person_id, workspace_id, goal_id, source_id);
create index identity_link_person on identity_link(person_id);
create index identity_member_workspace on identity_member(workspace_id);

create trigger rotate before insert or update on identity_person for each row execute function identity_rotate();
create trigger rotate before insert or update on identity_workspace for each row execute function identity_rotate();
create trigger rotate before insert or update on identity_member for each row execute function identity_rotate();
create trigger rotate before insert or update on identity_goal for each row execute function identity_rotate();
create trigger rotate before insert or update on identity_source for each row execute function identity_rotate();

-- A verification change must invalidate grants even after reverification.
create function identity_account_changed() returns trigger language plpgsql as $$
begin
    update identity_person set revision = default where person_id = new.id;
    return new;
end $$;
create trigger rotate_identity after update of email, "emailVerified" on "user"
    for each row when (old.email is distinct from new.email
        or old."emailVerified" is distinct from new."emailVerified")
    execute function identity_account_changed();

create view identity_authority as
select person_id, workspace_id, goal_id, m.role, g.state, p.paused, g.expires_at,
       p.work and w.work and g.work and m.role <> 'viewer' as work,
       p.notify and w.notify and g.notify and m.role <> 'viewer' as notify,
       p.initiative and w.initiative and g.initiative and m.role <> 'viewer' as initiative,
       jsonb_build_object('work', g.work, 'notify', g.notify, 'initiative', g.initiative) as configured,
       g.revision as goal_revision,
       concat_ws('/',p.revision,w.revision,m.revision,g.revision) as revision
from identity_person p
join identity_member m using (person_id)
join identity_workspace w using (workspace_id)
join identity_goal g using (person_id, workspace_id)
join "user" u on u.id = person_id
where m.active and u."emailVerified";
