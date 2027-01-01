# Dependency reachability review — 2027-01-01

This is a local audit of the pinned lockfile (SHA-256
`149151afd389f1a964f3e83a830b01c484123cdc7f664fbd7eb2a75b57d20a2c`)
and the generated Lambda bundle. It does not certify the full supply chain as safe.

- `npm audit --omit=dev --json`: four moderate findings; no high or critical.
- `npm ls minimatch semver --omit=dev`: the findings are in the CDK build tree:
  aws-cdk-lib 2.273.0, cloud-assembly-schema 54.26.0, minimatch 10.2.5 and semver 7.8.5.
- Advisories: [minimatch globparts amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249),
  [minimatch escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
  [semver range parsing](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
- `npm run bundle` produced a self-contained Lambda artifact. Inspecting its esbuild
  metafile (543 inputs) found zero input paths under aws-cdk-lib,
  @aws-cdk/cloud-assembly-schema, minimatch semver, cross-spawn or js-yaml, and external imports only
  from Node.js built-ins. The bundle/infra regression now asserts these package
  paths remain absent. This establishes that those specific package nodes are
  not included in this artifact, not that other copies, dynamic behaviors or all
  deployed/build-tool vulnerabilities have been ruled out.
- The previous exact-head CI and pre-update local audit reported 31 dev-inclusive findings (29 moderate, one high, one critical). Compatible transitive lock-only updates changed exactly cross-spawn 7.0.6 to 7.1.2 and js-yaml 3.15.2 to 3.15.3; npm generated and verified the registry integrity values. No other lock entry or package.json changed. Fresh full audit after reinstall reports 29 moderate, zero high/critical. The corrected nodes are dev-tool dependencies of ESLint/Jest/execa and the Jest/ts-jest coverage tooling and were not present in the Lambda bundle before this update. Current CI must recheck advisories. Build/synthesis/CI tools still execute the affected dependency tree;
  absent runtime paths do not excuse build-time risk. The owner must review and
  remediate/formally accept findings before production. Keep dependency changes
  separate and inspect exact lockfile and bundle diffs.

Only the two scoped transitive upgrades above were performed. No deployment, AWS model call or live exploit test was performed.

Resolved dev advisories: [cross-spawn Windows command injection](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [cross-spawn argument injection](https://github.com/advisories/GHSA-m6qr-m48x-3xhh), [cross-spawn command injection](https://github.com/advisories/GHSA-w3gc-668g-rf8f), [js-yaml resource consumption](https://github.com/advisories/GHSA-2xrw-5p2q-h55j).
