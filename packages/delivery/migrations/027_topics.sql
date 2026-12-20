-- Optional after 025. Stable host keys are independent of goals and routes.
alter table delivery_policy add column offer_topic uuid;

create table delivery_topic (
    person_id identity_key references identity_person,
    topic_id uuid,
    history_complete boolean not null default false,
    primary key (person_id, topic_id)
);

-- Append only. The host authenticates the original owner event and its order.
create table delivery_topic_decision (
    event_id uuid primary key,
    person_id identity_key not null,
    topic_id uuid not null,
    ordinal bigint not null check (ordinal > 0),
    action text not null check (action in ('decline','reopen')),
    decline_id uuid references delivery_topic_decision,
    check ((action = 'reopen') = (decline_id is not null)),
    unique (person_id, topic_id, ordinal),
    foreign key (person_id, topic_id) references delivery_topic
);
