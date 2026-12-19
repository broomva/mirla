-- Optional local policy. The host classifies the purpose before review.
alter table delivery_policy add column optional_suggestion boolean not null default false;

create table delivery_attention (
    person_id identity_key primary key references identity_person,
    starts_at timestamptz not null,
    ends_at timestamptz not null,
    allowance integer not null check (allowance between 0 and 10000),
    history_complete boolean not null default false,
    check (isfinite(starts_at) and isfinite(ends_at) and starts_at < ends_at)
);

-- Retain the original classification across policy edits and channel changes.
alter table delivery_receipt add column suggestion_person identity_key references identity_person;
create index delivery_suggestion_window on delivery_receipt(suggestion_person,recorded_at)
    where outcome='accepted' and suggestion_person is not null;

alter table delivery_receipt drop constraint delivery_receipt_outcome_check,
    add constraint delivery_receipt_outcome_check check (outcome in
        ('accepted','rejected','silent','duplicate','stale','denied','window','quiet','abandoned',
         'attention_pending','limited'));
