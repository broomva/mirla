# Engineering controls

The [contributor index](AGENTS.md) routes work. The [policy](.control/policy.yaml) configures bstack's PR gate for its operators. GitHub runs [the checks](.github/workflows/check.yml). A local checkout alone cannot enforce remote merge policy.

## Independent review

Mirla requires exactly two blinded governance reviews, B and C. Both use Google Gemini Neon on Vertex AI. Give each reviewer a separate task with the same commit and review packet. Keep each raw receipt and its task ID. Record Google as the vendor for both.

Verify each receipt separately under the union policy. Check the task, model, stratum, commit and packet digest before recording a verdict. Both reviews must approve. Use the lower score. Resolve findings and repeat both reviews whenever the commit or packet changes.

CI checks the panel configuration. The merge operator checks the recorded verdict and required checks. A missing or rejected review blocks the merge.

## Verify a change

1. Run the focused command from the relevant guide. Check the result and a meaningful failure case.
2. Run `bun run check` before handoff. Inspect which suites executed. Docker cases require [explicit local configuration](packages/sandbox/README.md#local-tests).
3. For workflow or guide edits run `python3 -I scripts/workspace.py` with Python 3.12, PyYAML 6.0.5 and Mistune 3.4.0. Run `bash scripts/governance.sh` for the complete stability check and rule replay. Set `BSTACK_ROOT` to a bstack checkout and `BSTACK_CORRECT` to the correct skill's `scripts/correct.py` if they are outside the default skill directory. The workflow pins both revisions.
4. Review the exact commit. After a merge compare the resulting tree with the tested combination and rerun affected checks.

## Credential exits

After the frozen install, run `bun --no-env-file tests/credential-exits.ts` and `bun --no-env-file test tests/credential-exits.test.ts tests/architecture.test.ts`. Governance and the architecture suite compare broker token and webhook key access with the [versioned manifest](tests/credential-exits.json). A new `connection.read` callback, moving an authorization header to a body or removing a declared reader must fail until the code and inventory agree. Review the actual destination, justification and owner before changing an entry. Never include credential values.

The [checker](tests/credential-exits.ts) parses the listed source extensions under apps, packages, integrations, scripts and evals. It skips test files and test directories. It tracks recognizable syntax including aliases and destructuring, grouping destination classes by file, symbol and credential. A second use in the same class can leave that set unchanged. The manifest also pins the source of declared readers, recognized direct broker connection imports and re-exports, and resolved credential helpers. Even formatting changes to these files require review. Inspect the entire diff and the destination classes before updating a file's `reviewedSources` entry with `shasum -a 256 <file>`. A matching digest identifies reviewed code. It cannot establish that newly approved code is safe. The analyzer can miss shadowing, indirect mutation, nested closures and type wrappers. Review those paths explicitly. Dynamic dispatch, generated code, reflection and arbitrary cross-module data flow are outside its guarantees. Runtime authority and destination checks remain necessary.

## Turn a correction into a check

When a mistake recurs, prefer an API or type that removes the invalid state. Otherwise place the check at the boundary that sees it. Make failures name the repair. Add the failing example and a nearby allowed case to the [rule registry](.control/rules.yaml) or the owning test suite. Reproduce the failure before relying on the fix. Keep subjective choices in the guides.

The repository uses a scoped bstack v0.59.1 bootstrap. The [stability parameters](.control/rcs-parameters.toml) are template defaults. Replay detects configuration drift and does not measure product reliability. Host session hooks, automatic updates, credentials, private activity logs and schedulers stay outside the public repository.

The [synthetic terminal controls](evals/personal/AGENTS.md#synthetic-terminal) use the same verifier in the operator replay and the registry. Run `python3 -I -B evals/personal/integration/verify.py valid` for a passing control. Substitute `failed` to check an accepted answer without a passing grade or `wrong-reply` to check stale released bytes. Both must exit 1 with a specific repair. Run one control at a time. Unknown or extra arguments exit 2. Registry replay exercises the verifier alone. Run the terminal command separately for worker evidence.
