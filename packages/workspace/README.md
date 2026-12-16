# Private workspace revisions

PA-03, PA-05 and PA-18. Apply `migrations/003_workspace.sql` after the identity migration. Construct `createWorkspace` on the server with the same PostgreSQL pool and identity service, plus a trusted verifier. Keep the database, execution references and sharing controls outside worker and model access.

- Admit the authenticated origin with the target workspace and goal. Pass the resulting execution to operations. Every call rechecks identity and locks the current grant and credential at commit. Viewers can read their own files and exact shares. Changes require effective work permission. Only expose share and revoke to explicit user requests with the original authenticated origin. Revocation needs no work permission but requires a current admission.
- Create a project, then import bytes using relative, case-sensitive paths. Search paths with `history` and filter by `current` for the directory. Staging records a whole-file replacement against a published base or a new file with a null base. Reference published input revision IDs from the same project. Use `diff` for before and after bytes. Never execute or render untrusted file content directly.
- Publish with the staging execution. The verifier receives the stored candidate and returns nonempty check descriptions on success or null on failure. It must be safe to retry. A thrown error aborts publication. A stale base or occupied path returns a conflict. Inspect preserved candidates and stage a reconciled change against the latest head. Restore copies a published revision onto the observed head as a new checked revision.
- A recipient must have current access to the same workspace and goal. Preview returns up to 4096 bytes. Export includes the path, revision ID, size, SHA-256 digest and bytes. Download returns only bytes. Shares exclude private provenance, history and successors. Reauthorize every fetch and disable transport caching. Revocation cannot recover copies already downloaded.

## Agent homes and owner controls

Apply [013](migrations/013_agent_isolation.sql) in one transaction after [011](../agents/migrations/011_agents.sql), workspace and any memory, context and skills tables. Migration replay preserves existing bindings. Legacy projects, knowledge, learning, credentials, checkpoints and recipient grants follow the original roster ID. Resolve missing enrollment records before migration. New projects belong to the execution agent.

Use `shareWithAgent` with original owner headers, scope, published revision and a reader naming person, agent and expiry. Access permits reading those bytes and explicitly attached shared annotations. The older person-only sharing call addresses the recipient’s original agent. New and migrated shares expire by the earlier of the owner’s and recipient’s goal deadlines at grant or migration time. Use `ownerProjects`, `ownerHistory`, `ownerInspect`, `ownerRevoke` and `deleteProject` with web headers for independent owner control. Project deletion hides all revisions and dependent recall and revokes grants. Immutable revision bytes remain in storage.

## Local evidence and limits

Use a disposable PostgreSQL cluster with a private Unix socket, synthetic role `synthetic` and database `postgres`. Set `MIRLA_TEST_SOCKET` to the socket directory and run `bun test packages/workspace`. Tests skip without it.

A1 exercises service reconstruction, duplicate names and changed authority. A2 exercises CSV edits, provenance and restore. A8 exercises a synthetic verifier, competing writes and transaction rollback. A25 covers exact sharing and revocation. These tests use synthetic accounts and channel proofs. They do not cover workbook generation, sandbox or network isolation, live delivery, or user interfaces. Publication is atomic per file. Storage and reads use PostgreSQL byte arrays in memory. Upstream services must bound input sizes and supply actual validation and execution policy.
