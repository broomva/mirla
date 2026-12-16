-- The goal lock serializes enqueue operations for each task. Existing
-- inbox rows receive stable positions, but their original order is unknown.
alter table commitment_event add column enqueue_order bigint generated always as identity;
