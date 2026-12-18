-- An absent policy preserves the original free-text subscription.
alter table agent_finding_subscription add column if not exists requirement jsonb;
-- Keep only revision references. The turn already binds operation, cause,
-- mandate, prior version and published version.
alter table agent_finding_turn add column if not exists support jsonb;
