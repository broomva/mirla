-- Original questions remain private history. A null choice records dismissal.
create table worker_owner_resolution (
    batch uuid primary key references worker_owner_decision(batch),
    revision text not null,
    choice text check (octet_length(choice) between 1 and 128),
    resolved_at timestamptz not null default clock_timestamp()
);
