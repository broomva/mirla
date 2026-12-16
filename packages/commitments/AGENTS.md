# Goals and events

Follow [event scheduling](events/index.ts) into [goal claims](goals/index.ts). Keep event order durable across lease changes. Check the [authority boundary](goals/authority.ts) before changing cancellation or renewal.

Use `InvalidCommitment` for rejected booking and edit inputs so callers can distinguish them from infrastructure failures. Use controlled clocks in the [event tests](events/index.test.ts). Replace a lease in the [goal tests](goals/index.test.ts), retry the previous worker and verify it cannot commit or duplicate a delivery.

From the [repository root](../../AGENTS.md) run `bun run check packages/commitments`.
