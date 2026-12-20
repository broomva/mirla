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
    -- Only declines can be referenced, once, within the original scope.
    decline_event uuid generated always as
        (case when action='decline' then event_id end) stored,
    unique (person_id, topic_id, decline_event),
    decline_id uuid unique,
    foreign key (person_id, topic_id, decline_id)
        references delivery_topic_decision(person_id, topic_id, decline_event),
    check ((action = 'reopen') = (decline_id is not null)),
    unique (person_id, topic_id, ordinal),
    foreign key (person_id, topic_id) references delivery_topic
);
