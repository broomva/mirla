create table provider_alert_event (
  origin text not null,
  grant_id uuid not null,
  scope text not null,
  position bigint not null check (position > 0),
  event_id uuid not null,
  revision text not null,
  outcome text not null check (outcome in ('pending','allowed','stale','denied')),
  receipt uuid,
  primary key (origin, grant_id, position),
  unique (origin, grant_id, event_id),
  check ((outcome = 'pending') = (receipt is null))
);
