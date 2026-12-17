-- One reference-only question for a standing decision. The cause is a
-- publication, never a question or answer. The purpose is fixed by the tool.
create table if not exists agent_peer_question (
    id uuid primary key default gen_random_uuid(),
    schema_version integer not null default 1 check(schema_version=1),
    purpose text not null default 'confirm_dependency' check(purpose='confirm_dependency'),
    operation_id text unique not null references agent_finding_turn(operation_id) on delete cascade,
    task uuid not null,
    cause uuid not null,
    foreign key(task,cause) references agent_finding_turn(task,event) on delete cascade,
    unique(task,cause),
    requester uuid not null,
    responder uuid not null check(requester<>responder),
    revision uuid not null references memory_disclosure on delete cascade,
    deadline timestamptz not null check(isfinite(deadline)),
    remaining bigint not null check(remaining>=0),
    result text check(result in ('answer','gap'))
);
