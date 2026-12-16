# Personal agent evaluations

Read the [acceptance scenarios](../../docs/specs/personal-agent.md#acceptance-criteria) alongside the [public probes](portfolio.ts) and [fixture guide](fixtures/README.md). Keep sealed cases, real user data and live credentials out of public fixtures.

Add a plausible wrong answer and a valid alternative to the [portfolio tests](portfolio.test.ts) when changing a grader. Report each family, variant and horizon independently. Public calibration cannot establish runtime behavior, sealed transfer or consented use.

From the [repository root](../../AGENTS.md) run `bun run check evals/personal`.
