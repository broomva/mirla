# Mirla contributor index

## What we build

Mirla is a proactive, always-on personal agent with its own computer. The person sets the outcome, grants, budget and interruption preferences. The model chooses a method and adapts its effort. The platform enforces current authority, privacy, spending limits and the integrity of external actions.

A mandate can outlive a session. Preserve files, corrections, commitments and receipts across interruptions. Reconcile uncertain effects before retrying. Stay quiet and spend no model tokens when idle. For example, if a venue moves, revise the saved itinerary and interrupt the person only if a decision is needed.

Mirla is the default primary agent. A [persistent teammate](docs/specs/personal-agent.md#persistent-agents) has its own identity, private history and bounded mandate. Use temporary workers for finite tasks and skills for reusable methods. Check the acting agent’s current grants and shared limits on every handoff and effect.

These are [product goals](docs/specs/personal-agent.md#objective). Check [current status](README.md) and the relevant tests before describing a capability as available.

## How we work

- **Think before coding.** Inspect the checkout, state assumptions and trace the change from its contract through callers, storage, tests and CI. Order work by dependencies. Probe uncertainty with a small, reversible experiment.
- **Simplicity first.** Give the model useful tools and faithful feedback. Try a tool, skill or adapter before specializing the core loop. Explain any exception against the [drift criteria](docs/specs/personal-agent.md#implementation-boundary-and-drift-control).
- **Make surgical changes.** Follow the nearest sound example, keep unrelated work intact and give parallel writers separate scopes. Leave a reproducible starting point for the next person or agent.
- **Verify the outcome.** Define observable success and a failure case before editing. Exercise the affected boundary. Reopen artifacts or compare independent receipts where possible. Missing evidence stays pending.
- **Developer experience is agent experience.** Make the correct path easy to discover and repeat. Fix recurring mistakes in the design or types first, then use an actionable lint, test or CI check. Replay a failing example and an allowed case. Reserve prose for judgment.

## Start here

Run from the repository root with the Bun version in [package.json](package.json).

```sh
bun install --frozen-lockfile
bun run check:fast
bun run check
```

The fast path skips PostgreSQL and Docker suites. The full path starts a disposable PostgreSQL cluster. See [setup and focused checks](README.md#development) and [Docker prerequisites](packages/sandbox/README.md#local-tests). Report skips explicitly.

## Find the owner

Read the destination workspace’s AGENTS.md before editing, including when starting at the root.

| Change                                              | Start here                                                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Browser, authentication boundary, personal controls | [Apps guide](apps/AGENTS.md)                                                                                                     |
| Execution, authority, data, budgets, isolation      | [Packages guide](packages/AGENTS.md)                                                                                             |
| Product promises and acceptance scenarios           | [Architecture](docs/specs/personal-agent.md#architecture) and [scenarios](docs/specs/personal-agent.md#acceptance-criteria)      |
| Outcome grading                                     | [Evaluation portfolio](docs/specs/personal-agent.md#evaluation-portfolio), [personal evaluation guide](evals/personal/AGENTS.md) |
| Eve terminal, output, reconnect and approvals       | [Eve setup, focused check and failure controls](scripts/eve-compat/README.md)                                                    |
| Provider independence                               | [Contract](docs/specs/personal-agent.md#domain-providers) and [architecture tests](tests/architecture.test.ts)                   |
| Task graph, CI, recurring mistakes                  | [Turbo tasks](turbo.json), [workflow](.github/workflows/check.yml), [controls and replay](METALAYER.md)                          |

## Sources to maintain

- **Product contract.** The [feature map](docs/specs/personal-agent.md#goals-and-feature-map) defines PA-01–28. The [operational contracts](docs/specs/personal-agent.md#operational-contracts) and [A1–A48](docs/specs/personal-agent.md#acceptance-criteria) define observable behavior. Record a design decision and update the affected test before changing a principle or pass condition. Keep the [README](README.md) and [architecture tests](tests/architecture.test.ts) consistent with approved changes.
- **Evidence.** When a grader changes, reconcile the [portfolio](docs/specs/personal-agent.md#evaluation-portfolio), [public probes](evals/personal/portfolio.ts), [tests](evals/personal/portfolio.test.ts) and [fixture guide](evals/personal/fixtures/README.md). Report each family, variant and horizon separately. A gain elsewhere cannot offset a regression.
- **Toolchain.** Keep Bun workspace manifests, [lockfile](bun.lock), [Turbo graph](turbo.json), [check runner](scripts/check.sh), [CI](.github/workflows/check.yml) and [setup instructions](README.md#development) aligned. Check the stable release and compatibility before pinning an upgrade. Verify a frozen install.
- **Credential exits.** Follow the [static check and failure example](METALAYER.md#credential-exits) when changing broker custody or provider adapters.
- **Engineering controls.** Keep [policy](.control/policy.yaml), [rules and examples](.control/rules.yaml), [validation](scripts/workspace.py), [regression tests](scripts/test_workspace.py) and [operator instructions](METALAYER.md) consistent when changing a gate.

- **Local configuration.** Update [.env.example](.env.example) and [setup instructions](README.md#development) with every environment change. Include placeholders and safe defaults only. Preserve unrelated local values and verify that `.env` stays ignored.

## Keep the indexes current

Update guidance in the same change as the code it describes.

- When ownership, entry points, behavior or commands change, update the affected workspace’s AGENTS.md, its focused check and failure example. Follow incoming links and correct affected READMEs, examples and cross-workspace references.
- For a new workspace, add that guide and a sibling CLAUDE.md containing only `@AGENTS.md`. Link the guide from the nearest parent index using a relative Markdown link. Link each parent index from its nearest ancestor index so every route starts here. Link workspaces without a parent index directly from here.
- When moving, renaming or removing a workspace, update the manifests and both ends of every affected route. Search for the old path and package name with `git grep`. Remove obsolete links and guides.
- Before handoff, follow the route from this index, check heading links and run the documented focused command from the root. Run `bash scripts/governance.sh` with the [verification prerequisites](METALAYER.md#verify-a-change) to check index coverage, local files and Claude imports.

## Work safely

- Use an isolated worktree and a branch per change. On resumption inspect `git status -sb`, `git diff` and `git diff --cached`. Preserve unrelated edits. Reconcile uncertain effects before retrying.
- Let the model choose methods. Enforce current authority, budgets, isolation and effect integrity outside the model. Keep domain adapters in integrations and their databases separate.
- Keep code, paths, tests, prompts, documentation and commits in English. Localize user-facing copy and multilingual fixtures separately.
- This repository is public. Use synthetic data. Keep secrets, private logs, user messages, tracker metadata and internal paths out of commits, PRs and CI logs. Real delivery, billed calls, raw collection and live pilots require explicit scope and permission.
- Include affected PA and acceptance IDs, commands, outcomes, skips and limits in the PR. Public calibration, integrated runtime evidence, sealed evaluation and consented live use each need their own receipts.

For each changed behavior, exercise the running service with synthetic inputs and inspect the actual result, including a failure or recovery path. For model decisions use an authorized live model within the shared budget. Record revision, observed outcome, side effects, usage and gaps separately from automated checks and reviews. Keep blocked journeys pending and private receipts out of source control.
