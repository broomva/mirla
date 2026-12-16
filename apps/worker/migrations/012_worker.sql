-- Commit a local schedule change and its runtime lookup result together.
create table worker_receipt (
    operation_id text primary key references commitment_effect,
    evidence text not null
);
