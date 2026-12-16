-- Keep runtime dispatch and billing journals independent of prompt compaction.
create table context_checkpoint (
    task uuid primary key references commitment_task on delete cascade,
    generation int not null check (generation > 0),
    revision int not null,
    grant_revision text not null,
    source_id text,
    body jsonb not null
);
