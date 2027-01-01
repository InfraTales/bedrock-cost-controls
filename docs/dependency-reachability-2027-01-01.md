# Dependency reachability review — 2027-01-01

This is a local audit of the pinned lockfile (SHA-256
`bf761928fe680131d2a099bfffeb81162cc825c5d9a2c1707b7b13ee7a2346a8`)
and the generated Lambda bundle. It does not certify the full supply chain as safe.

- `npm audit --omit=dev --json`: four moderate findings; no high or critical.
- `npm ls minimatch semver --omit=dev`: the findings are in the CDK build tree:
  aws-cdk-lib 2.273.0, cloud-assembly-schema 54.26.0, minimatch 10.2.5 and semver 7.8.5.
- Advisories: [minimatch globparts amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249),
  [minimatch escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
  [semver range parsing](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
- `npm run bundle` produced a self-contained Lambda artifact. Inspecting its esbuild
  metafile (543 inputs) found zero input paths under aws-cdk-lib,
  @aws-cdk/cloud-assembly-schema, minimatch or semver, and external imports only
  from Node.js built-ins. The bundle/infra regression now asserts these package
  paths remain absent. This establishes that those specific package nodes are
  not included in this artifact, not that other copies, dynamic behaviors or all
  deployed/build-tool vulnerabilities have been ruled out.
- The previous exact-head CI reported 31 dev-inclusive findings (29 moderate,
  one high, one critical). The lockfile is unchanged; current CI must recheck
  advisories. Build/synthesis/CI tools still execute the affected dependency tree;
  absent runtime paths do not excuse build-time risk. The owner must review and
  remediate/formally accept findings before production. Keep dependency changes
  separate and inspect exact lockfile and bundle diffs.

No dependency upgrade, deployment, AWS model call or live exploit test was performed.
