# Dependency Management

## Update ownership

- **[Renovate](../../renovate.json)** owns scheduled non-security updates for npm,
  GitHub Actions, container images, and the configured runtime and package-manager
  pins. Its Dependency Dashboard tracks proposals, including those requiring
  approval.
- **GitHub Dependabot** owns vulnerability alerts and security-update pull requests.
  Do not enable a second non-security version-update schedule in Dependabot.

GitHub auto-merge is the single merge authority for dependency-bot pull
requests. Renovate runs every Monday between 03:00 and 07:00 Europe/Istanbul and
sends every non-major update in one grouped pull request. Majors open once a
month after fourteen days on the registry, one PR each, and TypeScript quality
toolchain majors open together. Renovate enables GitHub auto-merge on each PR;
GitHub squash-merges it once it is not a draft, has no unresolved review thread
and passes every required ruleset check on a head that is up to date with
`main`. This includes the MCP SDK, SSH/runtime dependencies, security updates
and changes to automation files. Renovate keeps its branches current with
`rebaseWhen: behind-base-branch`, and runtime-affecting packages carry an
informational `runtime-risk` label only. A maintainer can stop a specific PR by
turning off its auto-merge. Node.js and pnpm major jumps are not opened
automatically because they change engines, `.nvmrc`, workflows and images
together.

When both bots propose the same package, prefer the Dependabot PR only if it
addresses an active vulnerability alert; otherwise retain the Renovate PR.
See [Dependency Automation](../../CONTRIBUTING.md#dependency-automation) for
the contributor workflow.

## Release-age policy

Routine npm updates use a seven-day (10,080-minute) minimum release age in both
[Renovate](../../renovate.json) and [pnpm](../../pnpm-workspace.yaml).
Renovate delegates lockfile resolution to the package manager, so the native
pnpm policy also covers transitive versions selected during lockfile maintenance.
Strict resolution rejects a version range with no eligible release rather than
silently choosing a younger version. Frozen installs verify the locked graph.
All audit and CI gates remain in place for lockfile maintenance.

The December 2026 rollout used temporary exact-version exceptions for
previously accepted releases. Those transition exceptions have expired and
the strict policy now applies without an exclusion list.

Release-age exceptions are not vulnerability audit exceptions. Remove each
entry from `minimumReleaseAgeExclude` once its date has passed, or earlier if
the exact version leaves the lockfile. Remove the list when it is empty. Do not
broaden an exact exception to a package name, scope, or version range.

For urgent vulnerability remediation before the seven-day cutoff, document the
advisory, affected and fixed versions, registry integrity, risk of waiting,
and removal date in the reviewed dependency PR. If necessary, add only the
specific fixed version to `minimumReleaseAgeExclude`. Keep frozen installation,
strict resolution, audit, license, and all required checks enabled. Remove the
exception after the release has aged seven days. Never use a global age-policy
override or trust the lockfile to make a routine update pass.

Before merging lockfile changes, verify the exact graph with
`pnpm install --frozen-lockfile --lockfile-only --ignore-scripts` and review the
dependency and security results. See the official
[pnpm supply-chain controls](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)
and [Renovate minimum release age](https://docs.renovatebot.com/key-concepts/minimum-release-age/).

## Vulnerability response

- `pnpm audit --audit-level moderate` (the `audit` script) runs as part of
  `check:quality`.
- The `Dependency Review` job in [ci.yml](../../.github/workflows/ci.yml) is the single
  canonical dependency review for pull requests. It uses
  `dependency-review-action` with `fail-on-severity: moderate`, so a newly introduced
  advisory rated moderate, high, or critical blocks the pull request. A second standalone
  dependency-review workflow is intentionally not used because duplicate checks can apply
  contradictory thresholds and create ambiguous merge signals.
- The same job enforces the repository license allowlist. The allowlist is kept identical
  to [scripts/check-licenses.mjs](../../scripts/check-licenses.mjs) by a regression test;
  changing either policy requires a reviewed pull request that updates both surfaces.
- Keep the GitHub dependency graph, Dependabot alerts, and Dependabot security
  updates enabled in repository security settings. These controls are independent
  of Renovate's scheduled version updates; verify their live status rather than
  relying on historical audit snapshots.

### Published artifact verification

`pnpm run audit:packed` installs the generated npm tarball in a clean consumer project
and audits the resolved production graph without inheriting workspace overrides. Any
remaining finding must match the machine-readable, time-bounded policy in
[dependency-audit-exceptions.json](../security/dependency-audit-exceptions.json) and the
public rationale in [Dependency Audit Exceptions](../security/dependency-audit-exceptions.md).
Unexpected, expired, or stale exceptions fail the package gate.

## License compliance

[scripts/check-licenses.mjs](../../scripts/check-licenses.mjs) enforces an allowlist
(MIT, Apache-2.0, BSD-2/3-Clause, BlueOak-1.0.0, CC-\*, ISC, Python-2.0, Unlicense)
against every resolved dependency, run via `pnpm run licenses:check` as part of
`check:quality`.

## Freshness (advisory)

`pnpm run check:freshness` (`scripts/check-dependency-freshness.mjs`) compares the
pinned Node.js floor, pnpm version, and dependency versions against upstream metadata,
producing `artifacts/dependency-freshness.{json,md}`. It's advisory unless a pinned
version is unsupported, EOL, deprecated, or vulnerable — see
[CONTRIBUTING.md](../../CONTRIBUTING.md) for the exact policy and
[docs/audit/2026-06-05-ecosystem-audit.md](../audit/2026-06-05-ecosystem-audit.md) for
a historical ecosystem audit.
