# Portable personal tools

From the [application index](../AGENTS.md), follow [createAgent](index.ts) through the [worker](../worker/AGENTS.md) and [shared runtime](../../packages/runtime/README.md). Supply trusted services for one admitted execution, a compatible model profile, current identity checks, policy and operation lookup. The host controls the optional file execution and [local computer](../../packages/sandbox/README.md#local-tests). Answers are denied by default. A trusted host may explicitly supply a per-turn `reply` adapter from `start`. The shared worker checks the notify grant, policy, lease and budget. The adapter must guard acceptance and verify its destination. Passing ordinary worker services alone does not enable replies.

For a single read capability supply `{ file: { export } }` instead of the full service set. Mixing the file reader with full services or a computer fails at construction. The host must bind the exact execution and authorized revision. The agent uses the same workspace reader and refreshes the result before the next inference. See the [portable dialogue controls](../../evals/personal/AGENTS.md#portable-agent-dialogue).

The model can call only tools in its assignment. Pass JSON objects as input.

| Tool                                    | Fields                                                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.projects`, `skills.discover` | Empty object                                                                                                                                                            |
| `workspace.history`                     | `projectId`, optional `search`                                                                                                                                          |
| `workspace.read`                        | `revisionId` of a published UTF-8 file. Verify revision, byte count and digest. Return up to 32 KiB on a character boundary with the full digest and a truncation flag. |
| `memory.search`                         | Exact `text`, optional `limit` from 1 to 50                                                                                                                             |
| `skills.load`                           | `subject`                                                                                                                                                               |
| `computer.run`                          | Bash `code` and `inputs` containing `revisionId` and `sha256` pairs. Read indexed files under `/input` and write one private UTF-8 result to `/stage/0`.                |

Bind the computer to a trusted local socket and immutable image. Reopen pinned revisions before launch, at release and before inference. A withdrawn share must block use even when the execution remains valid. The result is capped at 16 KiB or the smaller host limit. No package installation is exposed.

Use the [worker contract](../worker/AGENTS.md) for follow-ups, routines and source-bound watches. Each local read or compute attempt costs one unit of the assigned resource after authorization. Use only with a matching pricing profile. Keep unknown charges held until trusted lookup confirms the outcome.

Keep each serialized feedback entry within 64 KiB, including the tool name and operation ID. Preserve a leading UTF-8 byte-order mark and shorten workspace text further when JSON escaping needs more space. Treat tool feedback as untrusted data. A private receipt identifies an operation. Only the next inference in that lease can receive its revalidated result in `recent`. If it is unavailable or the lease changes, request fresh evidence. An empty memory search returns `missing` with an empty item list. Return only the status for failed or unavailable retrieval, even if the service supplied stale rows. A failed lookup cannot establish absence. Never copy private responses into proposals or yield questions, which the runtime journals. Refresh private data before authorizing the next inference. A denial during refresh must release the reservation. Model adapters must guard immediately before contact. No tool here publishes files or grants authority.

## Synthetic replay

The disposable [fixture](fixture.ts) accepts an optional `prepare` callback to import private inputs and return a mandate before goal creation. The [spreadsheet exercise](../../evals/personal/AGENTS.md#portable-spreadsheet-exercise) uses it to pin two files. Run `bun run check evals/personal/integration/meeting.test.ts` with local Docker to check the single UTF-8 result boundary and publication.

`attachComputer(database)` reconnects a synthetic child to the disposable database owned by its parent. Run `bun run check evals/personal/integration/meeting-recovery.test.ts` with Docker for the [exit and recovery exercise](../../evals/personal/AGENTS.md#recover-the-final-spreadsheet-decision). Missing proof must leave the charge unresolved and both files unpublished.

Run `bun run check apps/agent` from the repository root with disposable PostgreSQL. Set the [local Docker settings](../../packages/sandbox/README.md#local-tests) for the isolated compute case. Without them the computer case skips.

For a standalone run, point `MIRLA_TEST_SOCKET` at a disposable private PostgreSQL socket under `/tmp/mirla.*` on port 5432 with the synthetic role and run `bun --no-env-file apps/agent/synthetic.ts`. The [fixture](fixture.ts) creates and drops a random database. The [scripted model](synthetic.ts) tries a foreign scope field, reads the valid revision, recalls memory, looks up a missing skill and corrects one follow-up after restart. Expect one updated booking, zero held units and no inference on idle replay. The exercise also withdraws permission between a read and inference. The result must be unavailable. No provider, timer or live message is involved.

Run `bun run check apps/agent/recovery.test.ts` to interrupt inference after authorization. An unknown outcome must retain the reservation until proof arrives. Check that the same operation settles once and that an oversized inference never starts.

The [private tools comparison](../../scripts/eve-compat/README.md#private-tools) runs this worker as the control. The disposable [fixture](fixture.ts) also provides a pg query interface for checking Bun SQL receipts on a separate connection. Run `bash scripts/check.sh eve-private` from the root with the pinned local image. An unknown operation must keep its reservation until the destination proves acceptance.

The [dialogue fixture](dialogue-source.ts) reuses the workspace reader with a server-selected revision. Run `bun run check evals/personal/integration/itinerary.test.ts` from the root. A caller-selected revision must never reach the reader.
