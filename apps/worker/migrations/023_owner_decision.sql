-- Optional private decision requests. No routing address or delivery state.
create table worker_owner_decision (
    batch uuid primary key references worker_discovery(batch),
    owner_id text not null,
    revision text not null,
    question text not null check (octet_length(question) between 1 and 1024),
    choices jsonb not null check (jsonb_typeof(choices) = 'array' and jsonb_array_length(choices) between 2 and 8)
);
