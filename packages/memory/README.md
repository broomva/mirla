# Scoped memory

PA-06 and PA-14. Apply the identity and workspace migrations, then
`migrations/004_memory.sql`. Create the service with the same trusted pool and
identity service as the workspace. Pass server-admitted executions. Keep writes,
corrections and sharing decisions under application control. Never treat recalled
data as instructions or permission.

Apply [013](../workspace/migrations/013_agent_isolation.sql) after memory and the roster. All collections and semantic scores are scoped to an agent. Shared annotations retain the exact grant ID. A reader cannot correct or erase the writer’s record. Use `ownerRecords` and `ownerForget` with verified web headers for independent inspection and erasure.

- Session evidence follows the authenticated session, falling back to the
  execution for linked channels. Private records survive a fresh login. Both
  retain the originating execution as provenance. All reads match the workspace,
  goal and optional source grant.
- Project facts require an owned current file revision. Shared knowledge is an
  explicit annotation for one exact workspace share. Only store text approved
  for that recipient. Source-specific grants cannot publish shared knowledge.
  Revoking the share or replacing the file removes the annotation from recall.
- Use one subject per single-valued fact. Different assertions for the same
  subject signal possible contradiction, including beyond the result limit.
  Supply confidence for inference. Use `derive` for single-parent dependencies.
  Corrections replace a revision with direct evidence. Corrections and forgetting
  require write authority and cascade through descendants. Original workspace files retain their own history.
- Call `payload` anew for each model or worker request. Exact lookup supports
  literal substrings and revision IDs. Empty text lists visible evidence.
  Semantic mode requires a trusted local synchronous scorer returning 0 for
  unrelated passages and up to 1 for related passages. Only scores are cached
  under hashed scope, grant, revision and query keys. Use `open` with a memory
  revision to fetch the complete record and any authorized original bytes.
  Unavailable handles reveal no existence information. A failed lookup cannot
  establish absence.

Run `bun test packages/memory` with the disposable PostgreSQL socket configured
as in CI. A5 covers correction and forgetting only. A16 exercises the payload
builder at both boundaries. A17 uses synthetic similarity and a CSV original.
This package scans scoped records in memory. Bound passage sizes and scorer cost
upstream. It does not implement reflection, checkpoint compaction, live model
calls, or retraction of payloads already delivered.
