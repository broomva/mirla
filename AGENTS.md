# Contributing to Mirla

```sh
bun install --frozen-lockfile
bun run check:fast
bun run check
```

Use a clean branch and isolated worktree per change. See [setup and focused commands](README.md#development). Read the [architecture](docs/specs/personal-agent.md#architecture) and relevant [acceptance scenarios](docs/specs/personal-agent.md#acceptance-criteria) before editing.

## Where changes belong

- Keep the general loop independent of providers. Let the model choose its method. Enforce permissions, budgets, isolation and effect integrity outside the model. Test outcomes and denied effects.
- Keep Better Auth and execution identity in `packages/identity`, scoped reads in `packages/capabilities/broker`, and domain adapters in `integrations/`. Use public protocols. Never share provider databases or embed procurement logic in the loop.
- Put package tests beside the code, synthetic evaluation fixtures in `evals/personal/fixtures` and cross-package checks in `tests/`. Keep contributor tooling in `scripts/` separate from runtime behavior.
- Use Bun, TypeScript and Biome. Add dependencies only with consumers. Use English for code, paths, schema, tests, prompts, comments, docs and commits. Localize user-facing copy and multilingual fixtures separately.

## Evidence and recovery

Run the focused check during development and the full CI command before handoff. Include requirement and scenario IDs, commands, observed outcomes, skips and remaining limits in the PR. Distinguish local, simulated and live evidence.

After interruption, inspect `git status -sb`, `git diff` and `git diff --cached`. Preserve unrelated work, confirm the remaining scope and rerun the interrupted check from a fresh start. Verify any uncertain external effect before retrying it.

Use synthetic data. Keep secrets, private logs, tracker metadata, user messages and internal paths out of public artifacts and CI output. Keep untrusted CI unprivileged. Real delivery, billed calls, raw collection and live pilots require explicit scope and permission.
