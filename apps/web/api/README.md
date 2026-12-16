# Personal controls API

Mount the Fetch handler returned by `personalApi({origin, auth, pool, db, channels, verify})` at `/api/personal`. Supply the canonical browser origin, existing Better Auth instance, its PostgreSQL pool and a Bun SQL connection to the same migrated database. The host supplies the trusted channel verifier and local artifact verifier. No model, destination, signing key or provider is needed. Authentication routes stay with Better Auth.

Use POST with the session cookie, matching Origin and application/json. The body is one flat [Command](contract.ts). Unknown fields are rejected. Never send actor, execution or session IDs in the body. Use UTC ISO timestamps with milliseconds. All responses are private and no-store. Discard client previews on session or grant change and re-fetch on access.

A 200 response wraps the value in `{ "result": ... }`. Mutations return true unless specified below. Errors contain only an error code. Handle malformed commands (400), absent or unverified accounts (401), invalid origin, media type or unavailable scope (403), missing route (404), wrong method (405), denied, stale or conflicting operations (409) and service failures (503). Re-read state before retrying a mutation.

| Operation | Additional fields | Result |
| --- | --- | --- |
| directory | none | Authorized workspaceId and goalId pairs with role, grant state, expiry and optional goal status, revision and deadline |
| personal | none | work, notify, initiative, paused and revision |
| setPersonal | all fields from personal | Replaces defaults conditionally. Set paused for global pause and clear it to resume |
| grant | scope | revision, configured settings and effective authority including role and global pause |
| setGrant | scope, revision and flattened settings from grant | Sets work, notify, initiative, state and expiresAt. Revocation is terminal |
| sources / disconnect | scope / scope, sourceId, revision | Source IDs, active flags and revisions / revoke that source in this goal |
| goal | scope | Mandate, mandateExpiresAt, deadline, needsReassessment, status, revision, resource, ceiling, remaining, tasks with lease_end, reason, wake_at and checkpoint, history, artifacts and effects with recovery evidence |
| steer / pause / cancel | scope, revision, outcome, deadline / scope, revision / scope | Steering resumes a paused goal. Cancel always targets current work and fences children |
| usage | scope | cancelled, blocked, person and workspace balances with reserved, spent and available units, and goal receipts including pending holds |
| projects / history | scope / scope, projectId | Private projects / version manifests with provenance, head flag, checks and publication time |
| preview / export / diff | scope, revisionId | File metadata with base64 content (first 4096 bytes / complete) or owner-only before and after candidates |
| restore | scope, revisionId, baseId | New revision and publication status against expected head |
| shares / share / revoke | scope, revisionId / scope, revisionId, recipient / scope, shareId | Share history / shareId for a published revision and recipient account / withdraw that share |
| memory | source scope, text, limit | Exact retrieval status, items and more when available. Empty text browses visible evidence |
| correct / forget | source scope, revision, subject, assertion, expiresAt / source scope, revision | Replacement evidence / remove belief |
| commitments | source scope | Current grant's schedules with purpose, state, expiry and eligible next wake |
| editCommitment / moveCommitment / moveWeekly | source scope, id, action / source scope, id, at / source scope, id, zone, isoDay, time | Pause, resume or cancel using lowercase action, move an instant, or set local weekly time (HH:mm, ISO weekday) |

Scope means workspaceId and goalId. Source scope also requires sourceId, using null for direct work. Keep personal, authority, source, goal and artifact revisions separate. A grant change invalidates prior executions and subscriptions. Resume does not rebook old schedules. Usage, sources, disconnect, directory and consent controls remain accessible during global pause. Goal steering, workspace, memory and schedule operations require current admission and their normal service permissions. Zero budget alone never prevents these controls.

## Evidence and boundaries

The colocated tests exercise PA-01/02/05/10/18/21–23 with synthetic Better Auth accounts, PostgreSQL and a verified channel fixture. A1/A25 cover scoped file access and withdrawal, A20/A22 cover revocation and steering, and A26/A31/A32 cover exhausted balances, cancellation, lease fencing, checkpoints, denied allocation and reconciliation. These are API slices. They do not establish real transport delivery, provider disconnect beyond local grants, end-to-end recovery under model changes, effort selection or portfolio quality. No UI, live capture or new migration is included.
