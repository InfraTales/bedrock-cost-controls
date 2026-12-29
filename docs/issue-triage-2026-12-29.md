# Issue triage — 2026-12-29

Snapshot taken 2026-12-29 via the GitHub API (read-only). This is a point-in-time
triage note, not a live tracker; check GitHub for current state.

## Open issues

None. `list_issues` returned 0 open issues (and 0 issues in total) for
`InfraTales/bedrock-cost-controls` on 2026-12-29. An earlier portfolio audit
recorded "4 open issues"; that count matches the four open Dependabot pull
requests below, which GitHub's repository metadata counts alongside issues.

## Open pull requests (all Dependabot)

| PR | Title | Class | Recommendation |
|---|---|---|---|
| #11 | Bump actions/setup-node from 7.1.0 to 7.2.0 | CI tooling, patch/minor | Merge once CI is green; the workflow pins actions by SHA and this PR updates the pin. No runtime impact. |
| #10 | Bump the dev-tools group across 1 directory with 4 updates | Dev dependencies | Merge once CI (`npm run check` + DynamoDB Local integration + mutation check) is green. Dev-only, but the test toolchain is the proof surface, so do not merge on a red or skipped run. |
| #9 | Bump the cdk group across 1 directory with 3 updates | Infrastructure dependencies (aws-cdk-lib / aws-cdk) | Review the synth diff before merging: CDK bumps can change synthesized templates. Run `npm run check` and eyeball `cdk synth` output for IAM or resource changes, especially the Bedrock profile ARNs and conditions. |
| #7 | Bump the aws-sdk group with 5 updates | Runtime dependencies (AWS SDK clients bundled into the Lambda) | Highest attention of the four: these ship in the function bundle. Merge only with green unit + integration tests, and re-run the bundle test (`test/infra/bundle.test.ts`) that asserts the bundle imports nothing outside Node.js. |

None of the four is a bug report or a feature request; there is no user-reported
defect open against the gateway as of this snapshot. Suggested order: #11, #10,
#7, then #9 with a synth-diff review. Do not batch-merge all four without CI
running on the combined result, because #7 and #9 both touch code paths the
integration suite exercises.
