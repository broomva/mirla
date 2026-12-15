# Mirla development guide

Read [the specification](docs/specs/personal-agent.md) and the acceptance scenarios for the task. Preserve the model's freedom to choose its method. Enforce permissions, spending, isolation and effect integrity outside the model.

- Use English for paths, identifiers, schema, tests, comments, prompts, documentation and commits. Localize user-facing text and multilingual input fixtures separately.
- Keep the runtime independent of domain providers. Put adapters in integrations. Use public protocols. Never share a provider database or embed procurement logic in the loop.
- Use Bun, TypeScript, Biome and Better Auth for application identity. Add packages only when they have consumers.
- Use a clean branch and isolated worktree per change. Run bun install --frozen-lockfile and bun run check plus relevant integration tests. Include requirement IDs, evidence and limitations in the PR.
- This repository is public. Use synthetic data. Keep secrets, private work logs, tracker metadata, user messages and internal paths out of commits, CI logs and PRs. Avoid privileged CI for untrusted code.
- Default to local testing. Real delivery, billed calls, raw collection and live pilots require explicit scope and permission. Never count skipped or simulated tests as live verification.
