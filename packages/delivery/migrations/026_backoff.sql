-- Optional after 025. Both durations are elapsed seconds, independent of resets.
alter table delivery_attention
    add column response_seconds integer,
    add column backoff_seconds integer,
    add check ((response_seconds is null and backoff_seconds is null) or
               (response_seconds is not null and response_seconds > 0 and
                backoff_seconds is not null and backoff_seconds > 0));

-- Trusted intake records correlation only. Never store a message or change a grant.
create table delivery_offer_reply (
    operation_id text primary key references delivery_receipt,
    reply_id uuid unique not null,
    person_id identity_key not null references identity_person,
    link_id uuid not null references identity_link,
    received_at timestamptz not null default clock_timestamp()
);
