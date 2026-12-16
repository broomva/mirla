# Mirla contributor index

Run from the repository root with the Bun version in [package.json](package.json).

```sh
bun install --frozen-lockfile
bun run check:fast
bun run check
```

The fast path skips database suites. The full path starts a disposable PostgreSQL cluster. See [setup and focused checks](README.md#development) and [Docker prerequisites](packages/sandbox/README.md#local-tests). Report skips explicitly.

## Find the owner

Read the relevant local guide before editing, including when starting at the root.

| Change                                              | Start here                                                                                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser, authentication boundary, personal controls | [Apps guide](apps/AGENTS.md)                                                                                                                                                  |
| Execution, authority, data, budgets, isolation      | [Packages guide](packages/AGENTS.md)                                                                                                                                          |
| Product promises and acceptance scenarios           | [Architecture](docs/specs/personal-agent.md#architecture) and [scenarios](docs/specs/personal-agent.md#acceptance-criteria)                                                   |
| Outcome grading                                     | [Evaluation portfolio](docs/specs/personal-agent.md#evaluation-portfolio), [public examples](evals/personal/portfolio.ts), [fixture guide](evals/personal/fixtures/README.md) |
| Provider independence                               | [Contract](docs/specs/personal-agent.md#domain-providers) and [architecture tests](tests/architecture.test.ts)                                                                |
| Task graph, CI, recurring mistakes                  | [Turbo tasks](turbo.json), [workflow](.github/workflows/check.yml), [controls and replay](METALAYER.md)                                                                       |

## Work safely

- Use an isolated worktree and a branch per change. On resumption inspect `git status -sb`, `git diff` and `git diff --cached`. Preserve unrelated edits. Reconcile uncertain effects before retrying.
- Let the model choose methods. Enforce current authority, budgets, isolation and effect integrity outside the model. Keep domain adapters in integrations and their databases separate.
- Keep code, paths, tests, prompts, documentation and commits in English. Localize user-facing copy and multilingual fixtures separately.
- This repository is public. Use synthetic data. Keep secrets, private logs, user messages, tracker metadata and internal paths out of commits, PRs and CI logs. Real delivery, billed calls, raw collection and live pilots require explicit scope and permission.
- Include affected requirements, commands, outcomes, skips and limits in the PR. Public calibration, integrated runtime evidence, sealed evaluation and consented live use each need their own receipts.
