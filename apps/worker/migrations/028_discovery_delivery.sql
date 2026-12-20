-- Optional after 011, 015 and 022–027. A standing route is never a task or a send.
create table delivery_discovery_policy (
    subscription uuid primary key references personal_commitment,
    revision uuid not null default gen_random_uuid(),
    allowed boolean not null default false,
    link uuid not null references identity_link,
    channel identity_key not null,
    topic uuid not null,
    opens_at timestamptz not null,
    closes_at timestamptz not null,
    zone text not null check (timezone(zone, timestamptz '2000-01-01 00:00+00') is not null),
    quiet_start time,
    quiet_end time,
    check (isfinite(opens_at) and isfinite(closes_at) and opens_at < closes_at),
    check ((quiet_start is null) = (quiet_end is null))
);
create trigger rotate before insert or update on delivery_discovery_policy
    for each row execute function identity_rotate();

-- The local destination itself. Keep assigned task foreign keys intact.
create table delivery_discovery_receipt (
    batch uuid primary key references worker_owner_decision,
    subscription uuid not null references personal_commitment,
    operation_id text unique not null references billing_receipts,
    revision text not null,
    version int not null,
    policy uuid not null,
    suggestion_person identity_key not null references identity_person,
    agent_id uuid not null references agent_identity,
    link uuid not null references identity_link,
    channel identity_key not null,
    recorded_at timestamptz not null,
    notice text not null,
    unique(subscription,revision)
);

-- Discovery has no reply transport. It incurs the full unanswered wait.
create view delivery_optional_history as
 select operation_id,suggestion_person,recorded_at,outcome from delivery_receipt
 union all
 select operation_id,suggestion_person,recorded_at,'accepted' from delivery_discovery_receipt;
