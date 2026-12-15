# Mirla

Mirla is a personal assistant designed to keep working across conversations. Give it two spreadsheets, ask for an editable report, then replace a source file later. The goal is for Mirla to update the report and contact you only when a decision is needed.

**Status** · Architecture and test infrastructure. The assistant and provider integration are under development.

- [Architecture and feature map](docs/specs/personal-agent.md)
- [Optional domain providers](docs/specs/personal-agent.md#domain-providers)
- [Acceptance scenarios](docs/specs/personal-agent.md#acceptance-criteria)

## Development

Use Bun 1.4.2. No provider account or live credentials are required for the baseline checks.

```sh
bun install --frozen-lockfile
bun run check
```

The checks validate the specification and guard the provider boundary. Product behavior requires separate integration and pilot evidence.
