# Applications

Use the [repository commands](../AGENTS.md) and declare dependencies in the consuming app. Keep policy in the [owning packages](../packages/AGENTS.md).

- [Web](web/AGENTS.md) owns browser transport and personal controls. Show denial, pause, pending charges and recovery distinctly. Drop previews when a session or grant changes.
- [Portable agent](agent/AGENTS.md) binds scoped reads, optional isolated compute and an explicit host reply adapter to the shared worker.
- [Commitment worker](worker/AGENTS.md) owns durable subscriptions and resumption under a current lease.
