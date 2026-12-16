-- PA-26. Apply after 011 and the installed data packages in one transaction.
-- Legacy data belongs to the enrollment identity even after a primary transfer.
do $$
begin
    if exists(select from pg_attribute where attrelid=to_regclass('workspace_project')
        and attname='agent_id' and not attisdropped) then return; end if;

    alter table identity_source add column agent_id uuid;
    update identity_source s set agent_id=r.original_id from agent_roster r where r.person_id=s.person_id;
    alter table identity_source alter column agent_id set not null,
        add foreign key (person_id,agent_id) references agent_identity(person_id,agent_id) on delete cascade;

    alter table workspace_project add column agent_id uuid, add column deleted_at timestamptz;
    update workspace_project p set agent_id=r.original_id from agent_roster r where p.person_id=r.person_id;
    alter table workspace_project alter column agent_id set not null,
        drop constraint workspace_project_person_id_workspace_id_goal_id_name_key;
    create unique index workspace_home on workspace_project(person_id,workspace_id,goal_id,agent_id,name)
        where deleted_at is null;

    alter table workspace_share add column reader_id uuid, add column expires_at timestamptz;
    update workspace_share s set reader_id=r.original_id, expires_at=coalesce(
        (select least(g.expires_at,owner_goal.expires_at) from workspace_revision v join workspace_project p using(project_id)
         join identity_goal g using(workspace_id,goal_id)
         join identity_goal owner_goal on owner_goal.person_id=p.person_id
          and owner_goal.workspace_id=p.workspace_id and owner_goal.goal_id=p.goal_id
         where v.revision_id=s.revision_id and g.person_id=s.recipient),clock_timestamp())
        from agent_roster r where r.person_id=s.recipient;
    -- A removed recipient has no identity to inherit a grant.
    update workspace_share set revoked_at=coalesce(revoked_at,clock_timestamp()),expires_at=clock_timestamp() where reader_id is null;
    alter table workspace_share alter column expires_at set not null,
        add check (isfinite(expires_at) and (reader_id is not null or revoked_at is not null));
    drop index workspace_live_share;
    create unique index workspace_active_reader on workspace_share(revision_id,recipient,reader_id) where revoked_at is null;

end $$;

-- Optional stores may have been installed since the last run.
do $$
begin
    if to_regclass('memory_record') is not null and not exists(
        select from pg_attribute where attrelid=to_regclass('memory_record')
        and attname='agent_id' and not attisdropped) then
        alter table memory_record add column agent_id uuid;
        update memory_record m set agent_id=r.original_id from agent_roster r where r.person_id=m.person_id;
        alter table memory_record alter column agent_id set not null,
            add foreign key(person_id,agent_id) references agent_identity(person_id,agent_id) on delete cascade;
    end if;
    if to_regclass('skill_version') is not null and not exists(
        select from pg_attribute where attrelid=to_regclass('skill_version')
        and attname='agent_id' and not attisdropped) then
        alter table skill_version add column agent_id uuid;
        alter table skill_rejection add column agent_id uuid;
        alter table skill_use add column agent_id uuid;
        update skill_version v set agent_id=r.original_id from commitment_goal g join agent_roster r using(person_id) where g.id=v.goal;
        update skill_rejection v set agent_id=r.original_id from commitment_goal g join agent_roster r using(person_id) where g.id=v.goal;
        update skill_use v set agent_id=r.original_id from commitment_goal g join agent_roster r using(person_id) where g.id=v.goal;
        alter table skill_version alter column agent_id set not null;
        alter table skill_rejection drop constraint skill_rejection_pkey, add primary key(goal,agent_id,topic);
        alter table skill_use drop constraint skill_use_pkey, add primary key(goal,agent_id,run,topic);
    end if;
    if to_regclass('context_checkpoint') is not null and not exists(
        select from pg_attribute where attrelid=to_regclass('context_checkpoint')
        and attname='agent_id' and not attisdropped) then
        alter table context_checkpoint add column agent_id uuid, add column agent_revision uuid;
        update context_checkpoint c set agent_id=r.original_id from commitment_task t
            join commitment_goal g on g.id=t.goal join agent_roster r using(person_id) where t.id=c.task;
        update context_checkpoint c set agent_revision=i.revision from agent_identity i where i.agent_id=c.agent_id;
        alter table context_checkpoint alter column agent_id set not null, alter column agent_revision set not null;
    end if;
end $$;

-- Install both trigger functions alongside the storage tables, even on replay
-- with a different first schema. Keep their lookups on the same storage.
do $install$
declare
    previous_path text := current_setting('search_path');
    storage name := (select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where c.oid='workspace_project'::regclass);
begin
    perform set_config('search_path',format('%I, pg_temp',storage),true);

-- Existing trusted provisioning names the original agent. A sibling needs
-- its own explicit credential binding. Rebinding rotates the source revision.
create or replace function source_agent() returns trigger language plpgsql set search_path from current as $$
begin
    if new.agent_id is null then
        select original_id into new.agent_id from agent_roster where person_id=new.person_id;
    end if;
    return new;
end $$;
create or replace trigger source_agent before insert on identity_source for each row execute function source_agent();

-- Prevent a duplicate active grant, while allowing a new grant after expiry.
create or replace function workspace_grant_reader() returns trigger language plpgsql set search_path from current as $$
begin
    update workspace_share set revoked_at=clock_timestamp()
        where revision_id=new.revision_id and recipient=new.recipient and reader_id=new.reader_id
        and revoked_at is null and expires_at<=clock_timestamp();
    return new;
end $$;
create or replace trigger expire_reader before insert on workspace_share
    for each row execute function workspace_grant_reader();

    perform set_config('search_path',previous_path,true);
end $install$;
