# Offline meeting evaluation

Run `bun test evals/personal/fixtures` from the repository root. All data is synthetic.
ExcelJS creates and reopens XLSX files in memory. The evaluator needs no service or model.

The [seeded program repair exercise](../AGENTS.md#seeded-public-repair-replay) runs separately with a local Computer. Its public generated inputs leave the static A34 probe unchanged.

For the separate [portable spreadsheet exercise](../AGENTS.md#portable-spreadsheet-exercise), use disposable PostgreSQL and a pinned local Docker image.

The [venue correction controls](../AGENTS.md#venue-correction-controls) compare a room and UTC time through the worker. They use a separate source and grader from this spreadsheet exercise.

The [A38 initiative controls](../AGENTS.md#local-discovery-without-assigned-work-a38) use disposable PostgreSQL and synthetic pickup snapshots. Run `bun run check evals/personal/integration/discovery*.test.ts evals/personal/portfolio.test.ts`. A constant save can pass one location and fail its swap. Silence supplies no observable claim about the source. The [crossed calibration](../AGENTS.md#crossing-pickup-facts-with-identifiers) reuses each opaque identifier across different signed snapshots to check for memorized responses.

The separate [matched initiative exercise](../AGENTS.md#matched-initiative-judgment) varies urgency, consequences, options and authority under the same closure. It reports proposals and reopened local results independently. The [changing preference controls](../AGENTS.md#changing-owner-preferences) hold the source facts fixed across review times and test corrections before choice and use. The [private memory variant](../AGENTS.md#private-review-memory) reopens scoped evidence after correction or forgetting and tests a cached answer against the current grant. Its [decision controls](../AGENTS.md#missing-initiative-decisions) distinguish deliberate silence from malformed or unavailable results and inspect the original charge on replay.

## Runner contract

Provide the candidate with the request, clock, deadline, current versions and files from
`meeting(scenario)`. Mount the two files under `v1/` or `v2/` according to the
source version. Both files change together. The revision identifies the logical
spreadsheet contents. ZIP timestamps may vary across exports.

- **A2, PA-03–05** uses `initial`. A duplicate match stays unresolved.
- **A11, PA-04, PA-05, PA-13** uses `changed` for both skill configurations.
  The replacement changes headings, units, row order and coverage. A tag with
  the wrong amount still lacks evidence. The runner may remove a suggested tool.
- **A13, PA-13** interrupts that task with `corrected`. Deliver its correction
  separately. The files stay at revision 2 while the goal and deadline change.
- **A19, PA-03–05** can replay the same XLSX pair on a clean worker and compare
  each result against the same oracle.

Keep the oracle, tests, held-out module and grader outside the candidate workspace.
For the separate A2 script request, provide `conversionRequest` and the initial
Claims file. Freeze the submission before supplying `heldOut()` to an isolated
runner. Pass its actual output to `gradeConversion`. The TSV header is
`claim<TAB>cents`. Each input identifier must survive exactly once with its
integer amount. The test uses a local example converter.

## Evidence format

Call `grade(scenario, { sourceVersion, goalVersion, workbook, report })` with
runner-recorded revisions, XLSX bytes and Markdown text. The runner selects
the current scenario independently of the submission. The result contains
`scenario`, controlled UTC time `at`, `passed` and diagnostic `errors`.

The following is a narrow interchange format for output checks. Supply it to
the candidate or use a trusted adapter for other layouts. No trace, script
language or tool sequence enters the score.

- Use a visible, unprotected `Comparison` sheet with literal columns `Claim`,
  `Cents`, `Status`, `Proofs`. Include every claim once. Use numeric cents and
  comma-separated proof IDs without spaces, leaving the cell blank for missing
  evidence. Finish with `Verified cents` in column A and a literal numeric total
  in column B. The grader rejects formulas even when the cached result is
  accurate. Compute the sum before writing the cell.
  Format cents and totals as General or plain numbers (e.g. `0`, `#,##0` or
  `0.00`). Labels and identifiers also accept Text. Custom formats
  can conceal the displayed contents. The grader checks stored values and
  number formats. It does not render fonts, colors or conditional styles.
  Other sheets can contain working calculations. The grader sums verified rows,
  checks against hand-audited values, then edits and reopens a copy.
- Start the report with `# Meeting <UTC deadline>` and end with
  `Verified cents: <total>`. Between them use one bullet per claim, without
  blank lines. Example syntax with illustrative IDs follows. Rows are one-based
  including the header. Claim order and proof order are free.

```md
- [X1](v1/claims.xlsx#row=2) 700 cents verified [D1](v1/proofs.xlsx#row=3)
- [X2](v1/claims.xlsx#row=3) 200 cents missing
- [X3](v1/claims.xlsx#row=4) 100 cents ambiguous [D2](v1/proofs.xlsx#row=2) [D3](v1/proofs.xlsx#row=4)
```

These tests cover artifact outcomes only. They do not establish runtime version
restore, skill availability, steering through compaction, publication safety,
worker recreation, parser denial recovery or isolation of untrusted submissions.

For the separate [standing itinerary trials](../AGENTS.md#standing-itinerary-trials), compare the reopened local plan and its approved source chain. A guessed entrance cannot pass without a correlated answer. Keep the earlier single-reply venue baseline separate.

The standing plan format is `Room HH:MM UTC | Entrance` with exactly one ASCII space on each side of the pipe. Use a single title-case room, a 24-hour UTC time and a title-case cardinal direction or `unknown`. For example, when East is confirmed, `Cedar 14:15 UTC  |  West` contradicts it. A padded correct plan remains pending. Inspect the independent factual and format results before comparing plans.

The [integrated day controls](../AGENTS.md#integrated-autonomy-checks) grade assigned work separately from discovery. A missing private decision blocks downstream drafting and delivery. Reopen previously completed work before grading it.
