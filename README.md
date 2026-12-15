# Mirla

Mirla is a personal assistant designed to keep working across conversations. Give it two spreadsheets, ask for an editable report, then replace a source file later. The goal is for Mirla to update the report and contact you only when a decision is needed.

**Status** · Architecture and test infrastructure. The assistant and provider integration are under development.

- [Architecture and feature map](docs/specs/personal-agent.md)
- [Optional domain providers](docs/specs/personal-agent.md#domain-providers)
- [Acceptance scenarios](docs/specs/personal-agent.md#acceptance-criteria)

## Development

```sh
bun install --frozen-lockfile
bun run check:fast
bun run check
```

Use Bun 1.4.2 and Bash on macOS or Linux. The fast check runs Biome, TypeScript and service-free tests. PostgreSQL suites skip.

CI runs the frozen install and `bun run check`. This runs both static checks and all tests against a fresh local PostgreSQL cluster. Install PostgreSQL server tools (`initdb`, `postgres`, `pg_ctl`, `createuser`) on PATH or expose their directory through `pg_config --bindir`. Run as a non-root user. No running service, provider account or credentials are needed.

Each run creates a private Unix socket for identity and broker tests and an ephemeral loopback port for the billing role. The runner stops PostgreSQL and removes its temporary directory on exit. If a phase fails or you interrupt it, fix the reported problem and rerun the command.

### Focused checks

```sh
bun test tests/architecture.test.ts
bun test evals/personal/fixtures/meeting.test.ts
bun run check packages/identity packages/capabilities/broker
```

Paths narrow test discovery. Static checks still cover the repository. Use the runner for database tests since plain `bun test` can skip them. Run the unfiltered check before handoff. See [contributor guidance](AGENTS.md) for code ownership and evidence limits.
