# Engineering controls

The [contributor index](AGENTS.md) routes work. The [policy](.control/policy.yaml) configures bstack's PR gate for its operators. GitHub runs [the checks](.github/workflows/check.yml). A local checkout alone cannot enforce remote merge policy.

## Independent review

Mirla requires two independent reviews for governance changes. A is OpenAI Codex. C is Google Gemini on Vertex AI. Give separate reviewers the same commit and review packet. Record both decisions with the commit and packet digest. Resolve findings and repeat the reviews when the commit changes. A missing or rejected review blocks the merge.

CI checks the panel configuration. The merge operator verifies the actual review records and all required checks. Use a policy reader that supports the Mirla panel. A reader that requires three reviewers must stop on this policy.

## Verify a change

1. Run the focused command from the relevant guide. Check the result and a meaningful failure case.
2. Run `bun run check` before handoff. Inspect which suites executed. Docker cases require [explicit local configuration](packages/sandbox/README.md#local-tests).
3. For workflow or guide edits run `python3 -I scripts/workspace.py` with Python 3.12, PyYAML 6.0.5 and Mistune 3.4.0. Run `bash scripts/governance.sh` for the complete stability check and rule replay. Set `BSTACK_ROOT` to a bstack checkout and `BSTACK_CORRECT` to the correct skill's `scripts/correct.py` if they are outside the default skill directory. The workflow pins both revisions.
4. Review the exact commit. After a merge compare the resulting tree with the tested combination and rerun affected checks.

## Turn a correction into a check

When a mistake recurs, prefer an API or type that removes the invalid state. Otherwise place the check at the boundary that sees it. Make failures name the repair. Add the failing example and a nearby allowed case to the [rule registry](.control/rules.yaml) or the owning test suite. Reproduce the failure before relying on the fix. Keep subjective choices in the guides.

The repository uses a scoped bstack v0.59.1 bootstrap. The [stability parameters](.control/rcs-parameters.toml) are template defaults. Replay detects configuration drift and does not measure product reliability. Host session hooks, automatic updates, credentials, private activity logs and schedulers stay outside the public repository.

The [synthetic terminal controls](evals/personal/AGENTS.md#synthetic-terminal) use the same verifier in the operator replay and the registry. Run `python3 -I -B evals/personal/integration/verify.py valid` for a passing control. Substitute `failed` to check an accepted answer without a passing grade or `wrong-reply` to check stale released bytes. Both must exit 1 with a specific repair. Run one control at a time. Unknown or extra arguments exit 2. Registry replay exercises the verifier alone. Run the terminal command separately for worker evidence.
