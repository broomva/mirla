-- Trusted host projection. Evidence keys identify material changes across routes.
create table delivery_policy (
    goal uuid primary key references commitment_goal,
    revision uuid not null default gen_random_uuid(),
    evidence billing_key not null,
    previous text,
    preferences text not null,
    interruption_cost text not null,
    acknowledged boolean not null default false,
    allowed boolean not null default false,
    link uuid,
    channel identity_key,
    opens_at timestamptz not null,
    closes_at timestamptz not null,
    fresh_until timestamptz not null,
    -- Resolve the zone on every policy write, even with quiet hours disabled.
    zone text not null check (timezone(zone, timestamptz '2000-01-01 00:00+00') is not null),
    quiet_start time,
    quiet_end time,
    check (opens_at < closes_at),
    check ((quiet_start is null) = (quiet_end is null))
);
create trigger rotate before insert or update on delivery_policy
    for each row execute function identity_rotate();

-- NULL bounds disable quiet hours. Equal bounds cover the entire day.
create function delivery_quiet(zone_name text, starts time, ends time, instant timestamptz)
returns boolean language sql stable strict as $$
    select case when starts < ends then local_time >= starts and local_time < ends
                else local_time >= starts or local_time < ends end
    from (select (instant at time zone zone_name)::time as local_time) as clock
$$;

-- Private material stays separate from delivery receipts.
create table delivery_result (
    id uuid primary key default gen_random_uuid(),
    goal uuid not null references commitment_goal,
    goal_revision int not null,
    fence uuid not null,
    grant_revision text not null,
    policy uuid not null,
    evidence billing_key not null,
    artifact text not null,
    judgment jsonb not null,
    saved_at timestamptz not null default clock_timestamp()
);

-- Accepted rows are the synthetic destination itself. No external transport.
create table delivery_receipt (
    operation_id text primary key references commitment_effect,
    result uuid references delivery_result,
    goal uuid not null references commitment_goal,
    evidence billing_key,
    link uuid,
    channel text,
    outcome text not null check (outcome in
        ('accepted','rejected','silent','duplicate','stale','denied','window','quiet','abandoned')),
    recorded_at timestamptz not null default clock_timestamp(),
    check (outcome <> 'accepted' or
        (result is not null and evidence is not null and link is not null and channel is not null))
);
create unique index delivery_once on delivery_receipt(goal,evidence) where outcome='accepted';
