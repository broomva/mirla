# Scoped memory

Trace [memory operations](index.ts) through the [storage contract](README.md) and [migration](migrations/004_memory.sql). Bind recall to the current execution. Keep source scope and deletion state intact when materializing derived records.

Warm retrieval before erasure in the [memory tests](index.test.ts). Verify the erased item stays absent and an authorized control remains retrievable, so an outage cannot mimic forgetting.

From the [repository root](../../AGENTS.md) run `bun run check packages/memory`.

Apply [013](../workspace/migrations/013_agent_isolation.sql) after memory and the roster. In A43 share one revision with a sibling and warm semantic retrieval. Revoke it, reopen the evidence from a fresh execution and verify that a new share cannot revive the old annotation.

Keep the exact share IDs for the final expiry check after assignment locks. Run `bun run check packages/memory` for A43. Hold the reader assignment across expiry and verify that neither file bytes nor shared annotations are returned. Check the reverse order too. When an annotation expires first, deny open, evidence and payload reads while keeping the shared file available.

For search, check deadlines across all matched subjects before pagination. An expired contradiction must invalidate the answer even if it scored zero. An unrelated expiry must leave private matches available.

For SC1 and SC2 follow [approved project findings](README.md#approved-project-findings) and [017](migrations/017_records.sql). Run `bun run check packages/memory packages/workspace`. Verify that a named reader sees the approved assertion without file access. Withdraw the first grant in a dependency chain during a blocked read, reopen on a fresh connection and check that unrelated findings survive. Keep discovery, exact reads and publication retries on the same dependency checks.

For [standing findings](../../apps/worker/AGENTS.md#standing-findings), call `pinFinding` only inside an authenticated direct task transaction. Recheck the full dependency chain before committing the local result. Run `bun run check packages/memory apps/worker/findings.test.ts` and withdraw a grant during inference to verify withholding.
