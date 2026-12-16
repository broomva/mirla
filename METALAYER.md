# Engineering controls

The [contributor index](AGENTS.md) routes work. The [policy](.control/policy.yaml) configures bstack's PR gate for its operators. GitHub runs [the checks](.github/workflows/check.yml). A local checkout alone cannot enforce remote merge policy.

## Verify a change

1. Run the focused command from the relevant guide. Check the result and a meaningful failure case.
2. Run `bun run check` before handoff. Inspect which suites executed. Docker cases require [explicit local configuration](packages/sandbox/README.md#local-tests).
3. For workflow or guide edits run `python3 -I scripts/workspace.py` with Python 3.12, PyYAML 6.0.5 and Mistune 3.4.0. Run `bash scripts/governance.sh` for the complete stability check and rule replay. Set `BSTACK_ROOT` to a bstack checkout and `BSTACK_CORRECT` to the correct skill's `scripts/correct.py` if they are outside the default skill directory. The workflow pins both revisions.
4. Review the exact commit. After a merge compare the resulting tree with the tested combination and rerun affected checks.

## Turn a correction into a check

When a mistake recurs, prefer an API or type that removes the invalid state. Otherwise place the check at the boundary that sees it. Make failures name the repair. Add the failing example and a nearby allowed case to the [rule registry](.control/rules.yaml) or the owning test suite. Reproduce the failure before relying on the fix. Keep subjective choices in the guides.

The repository uses a scoped bstack v0.59.1 bootstrap. The [stability parameters](.control/rcs-parameters.toml) are template defaults. Replay detects configuration drift and does not measure product reliability. Host session hooks, automatic updates, credentials, private activity logs and schedulers stay outside the public repository.
