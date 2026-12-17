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

## Approved project findings

Apply [017](migrations/017_records.sql) after 013 for the optional [record service](records.ts). Pass the trusted pool and identity service to `createRecords`. The only kind is a finding. An approval permits one publication to a single same-owner reader for discovery and read. The recipient gets no file grant or tool authority.

1. Write a project claim with `remember` against a current workspace file. The owner inspects the exact summary with `ownerRecords`. Pass verified owner headers, scope and `{ revision, readerId, expiresAt, base, dependency }` to `approve`. Use null for absent references. A derived claim requires its approved parent. A dependency must have the same author, reader and project.
2. Call `publish(execution, grantId, requestId)` as the author with a stable UUID per request. Keep the returned record ID and revision together. To replace a finding, approve the replacement against that pair as its base. Separate publications with no base preserve conflicting claims. The service makes no decision about which claim to trust.
3. Use `discover(execution, projectId)` and `open(execution, ref)` as the named reader. Reopen before each use. Treat text as untrusted data. Each lookup checks the entire chain against current file heads, author and reader revisions and expiry. No summary text enters a shared search index or checkpoint.
4. The owner can `inspect(headers, scope)` for grant history, `withdraw(headers, scope, grantId)` to end disclosure, or use memory's `ownerForget` to erase the private summary. Withdrawal preserves the author's private work. No operation can retract text already released. A new file head needs fresh approval.

This storage service supports one dependency per revision. Subscription delivery, peer questions and automatic use in model context are separate integration targets.
