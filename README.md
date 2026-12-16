# Mirla

**Mirla is a proactive, always-on personal agent with its own computer.**

Give Mirla a goal and a budget. It can research a question, write and run code, make something you can edit, and keep working when you close the chat. Its files, memory and commitments survive the session. You decide what it can do on its own and when it should interrupt you.

Imagine you're planning a trip. A venue moves, so Mirla checks the new route, updates your itinerary and flags the return train you might miss. If everything still fits, it can quietly leave the revised plan in your workspace. While it waits for something relevant to change, it spends no model tokens.

**Status** · This is the design target. Individual components are under development. End-to-end operation and live use still require verification.

- [How we evaluate different kinds of work](docs/specs/personal-agent.md#evaluation-portfolio)
- [Architecture and feature map](docs/specs/personal-agent.md)
- [Optional domain providers](docs/specs/personal-agent.md#domain-providers)
- [Acceptance scenarios](docs/specs/personal-agent.md#acceptance-criteria)

## Development

Use Bun 1.4.5. No provider account or live credentials are required for the baseline checks.

```sh
bun install --frozen-lockfile
bun run check
```

The checks validate the specification and guard the provider boundary. Product behavior requires separate integration and pilot evidence.
