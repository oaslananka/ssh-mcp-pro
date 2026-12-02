# Release Process

## Prepare a version

Release Please v5 prepares Conventional Commit-driven version updates on `main`. A release PR updates `CHANGELOG.md`, package, registry metadata, client readiness metadata and embedded version strings together. Merge a release PR only after the normal protected-branch checks pass.

When an unreleased version reaches `main`, the `Release` workflow preflights the **frozen dependency installation, full quality check, dependency freshness, package build, SBOM, checksums and GitHub artifact attestations** before Release Please creates a draft targeting the exact source commit. The workflow verifies package, SBOM and runtime provenance and attaches only the seven intended release assets, then checks every uploaded SHA-256 digest and publishes the draft. Only then does it dispatch the tag-specific GHCR build. Ordinary main pushes without a new version do not repeat the heavy preflight.

## Installed agent acceptance

Run `pnpm run pack:install-smoke` to build and install the package in a temporary consumer directory. Alongside modern and legacy stdio negotiation, it exercises the installed agent's first-run browser handoff protocol, signed readiness, explicit device access, real native system status, policy denial, audit, local update status, offline/reconnect and removed-grant denial. The Linux package gate and Windows command-path job run the same scenario. A missing or skipped scenario fails the smoke check.

On Windows, the outbound agent's `get_system_status` returns JSON host name, OS family (`Windows_NT`), native OS release and total system memory in bytes using Node.js operating system APIs. The existing four field names are retained; `OsName` no longer promises a WMI edition caption. The basic status operation requires neither PowerShell module discovery nor WMI. Output limits and device authorization remain in force.

The control plane, OAuth identity, approval callback and device grant are isolated test fixtures. This is not evidence of an actual third-party hosted browser login, dashboard approval, native service installation, update or rollback. No production account, device or service is used.

## Automatic npm publication

**Merge the Release Please PR** to publish the new version automatically. After preflight checks, Release Please creates a draft; the workflow verifies and attaches assets before publishing, and the dependent `publish-npm` job publishes that exact artifact. No separate manual workflow or npm approval step is part of the normal path. `Actions → Release → Run workflow → main` remains available as an idempotent recovery action for a release that has already been published. Recover a failed draft finalization by rerunning failed jobs on the original release workflow run while the exact preflight artifact is retained. Matching existing assets are reused; different digests, unexpected assets, wrong sources or incomplete published releases fail closed. Do not delete, overwrite, move tags or manually publish an incomplete draft. A full rerun may generate different attestation bundle bytes; use the original artifact.

The `Publish verified GitHub Release to npm` job identifies the `package.json` version on `main`, locates its published GitHub Release, downloads the already-built `.tgz` and checksum, verifies the tag's source/version, checks SHA-256, package metadata and the GitHub attestation, then calls **`npm publish` directly with GitHub-hosted Actions OIDC**. A version already public on npm is not published twice. Newly accepted npm packages can remain invisible while registry processing finishes; the publishing job retries public visibility for up to 10 minutes without prompting for manual approval. After confirming that exact npm version and tarball integrity are public, it dispatches the matching MCP Registry publication job. npm Trusted Publisher must authorize `.github/workflows/release.yml` and permit **direct publication**, not stage-only. This is a provider-side prerequisite, not a second GitHub workflow.

GitHub does not override npm account/package security settings. If the npm publisher is configured for stage-only access or another mandatory owner restriction, the direct publish job fails clearly instead of silently staging or bypassing security. Avoid publishing historical versions to work around an npm account restriction; repair the publisher configuration through authorized account settings.

## GHCR and MCP Registry

The release workflow triggers `.github/workflows/docker.yml` with the verified `ssh-mcp-pro-vX.Y.Z` tag. GHCR must grant this repository's GitHub Actions **Write** access to the existing `ghcr.io/oaslananka/ssh-mcp-pro` package. Package access is managed through **GitHub Packages → Package settings → Manage Actions access**. Docker publishing verifies the release tag and package version before pushing both platform tags.

The MCP Registry job requires an existing GitHub Release and the *same publicly visible npm version*. It skips versions already registered and uses GitHub OIDC. There is no daily staged-publication reconciliation job. The automatic npm publish job dispatches MCP Registry publication only after npm confirms the matching version is public; manual recovery uses the same checks.

## Verify and troubleshoot

- `gh release view ssh-mcp-pro-vX.Y.Z --json assets` — the prepared GitHub Release.
- `gh run list --workflow release.yml` — release preparation, automatic npm publication and optional manual recovery status.
- `npm view ssh-mcp-pro@X.Y.Z version` — independently verify actual npm publication.
- `gh run list --workflow docker.yml` and `gh api users/oaslananka/packages/container/ssh-mcp-pro` — GHCR status.
- `gh run list --workflow publish-mcp-registry.yml` — MCP Registry publication.

Do not confuse a successful GitHub Release (or npm production environment deployment event) with a successful public npm/GHCR publication. Check the actual registry records before announcing an ecosystem release.
