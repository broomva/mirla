-- Optional one-turn execution journal. The lease-bound callback needs no journal.
create table if not exists worker_peer_decision (
    question uuid primary key references agent_peer_question on delete cascade,
    deadline timestamptz not null check (isfinite(deadline)),
    task uuid unique references commitment_task,
    maximum bigint check (maximum > 0),
    available bigint check (available >= 0),
    operation text unique references commitment_effect,
    revision uuid references memory_disclosure,
    check ((maximum is null) = (available is null)),
    check (task is null or (maximum is not null and maximum <= available)),
    check (operation is null or task is not null)
);
