-- Optional private work for a standing source grant, independent of assigned tasks.
create table worker_discovery (
    batch uuid primary key references personal_batch,
    agent_id text,
    agent_revision text,
    checked_at timestamptz,
    revision text not null,
    version integer not null,
    operation text unique references billing_receipts(operation_id),
    state text not null default 'ready' check (state in ('ready','obsolete','started','done','withheld','pending')),
    note text,
    check ((state in ('ready','obsolete')) = (operation is null)),
    check (note is null or (state = 'done' and octet_length(note) between 1 and 4096))
);
