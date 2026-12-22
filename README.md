# Mirla

**Mirla is a proactive, always-on personal agent with its own computer.**

Give Mirla a goal and a budget. It can research a question, write and run code, make something you can edit, and keep working when you close the chat. Its files, memory and commitments survive the session. You decide what it can do on its own and when it should interrupt you.

Imagine you're planning a trip. A venue moves, so Mirla checks the new route, updates your itinerary and flags the return train you might miss. If everything still fits, it can quietly leave the revised plan in your workspace. While it waits for something relevant to change, it spends no model tokens.

Start with Mirla alone. When a responsibility needs its own history, you can [create a persistent teammate](docs/specs/personal-agent.md#persistent-agents) by asking, “Create Atlas to follow these journals. Keep a private reading list and tell me only when a finding changes our plan.” You can also give Mirla limited permission to create teammates for you.

**Status** · This is the design target. Individual components are under development. End-to-end operation and live use still require verification.

- [Persistent agent behavior](docs/specs/personal-agent.md#persistent-agent-behavior) and [verification matrix](evals/personal/AGENTS.md#persistent-agent-verification)
- [How to verify a changing synthetic day](docs/specs/personal-agent.md#integrated-autonomy) · [execution guide](docs/specs/execution-frameworks.md#replaying-a-changing-day) · [local controls and gaps](evals/personal/AGENTS.md#integrated-autonomy-checks)
- [How we evaluate different kinds of work](docs/specs/personal-agent.md#evaluation-portfolio)
- [Architecture and feature map](docs/specs/personal-agent.md)
- [Eve integration proposal and framework audit](docs/specs/execution-frameworks.md)
- [Optional domain providers](docs/specs/personal-agent.md#domain-providers)
- [Acceptance scenarios](docs/specs/personal-agent.md#acceptance-criteria)

## Development

For local debugging, [inspect worker events and compare them with billing receipts](packages/observability/README.md#opt-in-evlog-wide-events). Tracing is opt-in and excludes prompts and responses.

Use Bun 1.4.5. No provider account or live credentials are required for the baseline checks.

For optional local verification, start from [the environment example](.env.example). Keep local values in the ignored `.env` file with owner-only read and write permissions (mode `0600`). Preserve existing settings and never put credentials in the tracked example. Use a short-lived development token from the intended Vercel project for AI Gateway. Keep provider credentials in BYOK. Refresh expired tokens before a live run. Configuration alone never authorizes spend, messaging or deployment.

```sh
bun install --frozen-lockfile
bun run check:fast
bun run check
```

Run the commands with Bash and Python 3.10 or newer on macOS or Linux. The fast check runs Biome, TypeScript and service-free tests. PostgreSQL and Docker suites skip.

Try the [local dialogue](evals/personal/AGENTS.md#reconnecting-dialogue) with `bash scripts/check.sh dialogue --interactive`. Enter `brief`, `correct` and `quiet` to exercise a correction across worker reconnects using synthetic data and a scripted model.

CI runs the frozen install and `bun run check`. This runs both static checks and the test graph with a fresh local PostgreSQL cluster. The disposable cluster tracks commit timestamps so review tests can distinguish insertion from durable commit. The full test graph runs at most two workspace tasks at once to limit concurrent database connections. Docker tests skip unless you supply a [local socket and approved image](packages/sandbox/README.md#local-tests). Install PostgreSQL server tools (`initdb`, `postgres`, `pg_ctl`) on PATH or expose their directory through `pg_config --bindir`. Run as a non-root user. No running service, provider account or credentials are needed.

Each run creates a private Unix socket and disables TCP connections. The runner stops PostgreSQL and removes its temporary directory on exit. If a phase fails or you interrupt it, fix the reported problem and rerun the command.

Turborepo follows direct dependencies in Bun workspace manifests. Inspect the graph with `./node_modules/.bin/turbo run test --dry=json`. Tests always rerun so a service-free result cannot stand in for a database run.

### Focused checks

To repeat the dialogue across local Eve listener restarts, follow the [worker terminal setup](scripts/eve-compat/README.md#worker-terminal) and run `bash scripts/check.sh eve-terminal --interactive`.

For [private synthetic observation](scripts/eve-compat/README.md#private-synthetic-observation), use `bash scripts/check.sh eve-dogfood --interactive`. This can display wrong or ungraded replies. Check the grades on stderr.

For [free-form synthetic messages](scripts/eve-compat/README.md#free-form-synthetic-dialogue), run `bash scripts/check.sh eve-free --interactive`. The local model is scripted and grades remain pending. Run `bash scripts/check.sh eve-read --interactive` for [one optional read of a synthetic itinerary](scripts/eve-compat/README.md#read-a-synthetic-itinerary) per turn. Use [the reconnect exercise](scripts/eve-compat/README.md#reconnect-after-an-interrupted-model-response) to stop the sending client and reconcile the first interrupted read response. [Check terminal output separately](scripts/eve-compat/README.md#check-terminal-output-separately) before counting a reply as printed.

For an opt-in local [elapsed silence observation](evals/personal/AGENTS.md#elapsed-silence), run `bash scripts/check.sh silence --short`. For matched solo and team [optional offers after deferral](evals/personal/AGENTS.md#optional-offer-silence), run `bash scripts/check.sh offer-silence --short`. Neither short control can certify a full day.

For the optional [Eve comparison](scripts/eve-compat/README.md), use Node 26 and npm 11.19 alongside Bun. Run `(cd scripts/eve-compat && npm ci --ignore-scripts --no-audit --no-fund)` and then `bash scripts/check.sh eve`. Use `bash scripts/check.sh eve-initiative` for [approval restart and delegation](scripts/eve-compat/README.md#approval-and-delegation). With the [local Docker prerequisites](packages/sandbox/README.md#local-tests), run [the private tools comparison](scripts/eve-compat/README.md#private-tools) using `bash scripts/check.sh eve-private`.

The [synthetic spreadsheet exercise](evals/personal/AGENTS.md#portable-spreadsheet-exercise) runs a scripted comparison in local Docker and checks the reopened workbook and report against public fixtures.

Run `bun run check apps/agent` for the [portable tool exercise](apps/agent/AGENTS.md#synthetic-replay) with a scripted model, private workspace, memory, skills and a recoverable follow-up. Isolated compute requires the optional local Docker settings. The [portable agent dialogue](evals/personal/AGENTS.md#portable-agent-dialogue) exercises two file revisions, a quiet turn and local replies through `createAgent` with disposable PostgreSQL. It can [reconcile an interrupted second inference](evals/personal/AGENTS.md#recover-an-interrupted-portable-read-response) with an independent receipt. Run [the reconnect terminal](scripts/eve-compat/README.md#reconnect-after-an-interrupted-model-response) with `--portable` to exercise that path through local Eve. The default uses a separate worker fixture.

```sh
bun test tests/architecture.test.ts
bun test evals/personal/fixtures/meeting.test.ts
bun run check packages/identity packages/capabilities/broker
```

Paths narrow test discovery. Static checks still cover the repository. Use the runner for database tests since plain `bun test` can skip them. Run the unfiltered check before handoff. See [contributor guidance](AGENTS.md) for code ownership and evidence limits.
