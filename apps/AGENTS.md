# Application boundaries

Start at the [repository index](../AGENTS.md). The [personal controls API](web/api/README.md) owns transport. Follow [Command](web/api/contract.ts) through the [handler](web/api/index.ts) to the package that owns each operation.

- Derive the actor from the verified Better Auth session. Check the browser origin and request shape before reading private state. Never accept a caller-supplied identity or execution handle.
- Recheck access on scoped operations. Drop previews when a session or grant changes. Keep responses private, uncached and free of internal failure details.
- Show pending charges, denial, pause and recovery distinctly. A quiet workspace should spend no model tokens while idle.
- Keep policy in [packages](../packages/AGENTS.md). When changing a command, update its type, handler, examples and [HTTP tests](web/api/index.test.ts) together.

From the root run `bun run check apps/web/api`. Exercise an allowed request and a denied or revoked one. Verify the rejected request leaves state unchanged. A handler test alone cannot establish that a deployed route is mounted.
