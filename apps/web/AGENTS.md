# Web controls

Trace a [command](api/contract.ts) through the [HTTP handler](api/index.ts) to [database controls](../../packages/database/AGENTS.md). Update the [API examples](api/README.md) alongside command changes.

Reject foreign origins and malformed requests before reading private state. Derive the actor from the verified session. Check that a revoked session cannot mutate a goal or recover a cached preview in the [HTTP suite](api/index.test.ts). Handler tests alone cannot verify a deployed route.

From the [repository root](../../AGENTS.md) run `bun run check apps/web/api`.
