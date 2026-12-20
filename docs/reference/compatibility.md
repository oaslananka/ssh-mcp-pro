# Compatibility Reference

## Node.js

| Requirement | Value | Source |
| --- | --- | --- |
| Minimum engine version | `>=22.24.0` | `package.json` |
| Tested LTS versions | 24.24.0 and 26.15.0, plus 22.24.0 in the compatibility job | `.github/workflows/ci.yml` |
| Local development / release builds | Node 24.24.0 / 26.15.0 | `.node-version`, `release.yml` |

Use a supported LTS line with current security patches.

## Package manager

pnpm `12.29.0`, enforced via `packageManager` in `package.json` and `engine-strict=true`.
npm/yarn are not supported installation paths for *developing* this repo (consumers
installing the published package via npm/npx are unaffected — see
[README.md#installation](../../README.md#installation)).

## Operating systems

| OS | Status | Evidence |
| --- | --- | --- |
| Linux | Passed | Primary CI target; SSH fixture-based integration/E2E tests |
| Windows command paths | Passed | Dedicated `test:integration:windows` project on `windows-2022`; the `Windows Command-Path Integration` job validates local PowerShell and package-manager dispatch, not a real Windows OpenSSH server |
| macOS | Needs human confirmation | Listed as a supported platform in `mcp.json` (`platforms: [linux, macos, windows]`) but no macOS-specific CI job was found — likely covered incidentally by the cross-platform Node.js/SSH code paths, not by a dedicated test |

## Container platforms

`linux/amd64`, `linux/arm64` — built and verified in `docker.yml` via Buildx + QEMU.

## MCP transport compatibility

| Transport | Status |
| --- | --- |
| stdio | Passed — default, used by all documented client configs |
| Streamable HTTP | Passed — `http`/`--transport=http`, with the non-loopback safety gate described in [SECURITY_DECISIONS.md](../../SECURITY_DECISIONS.md) |
| Legacy SSE | Deprecated - opt-in via `SSH_MCP_ENABLE_LEGACY_SSE`; see [migration guide](../../MIGRATION.md#migrate-legacy-httpsse-clients-to-streamable-http). Legacy Streamable HTTP remains supported |

## MCP client compatibility

Documented configs exist for a generic stdio client, VS Code, and Claude Desktop (see
[README.md#quickstart](../../README.md#quickstart)) plus connector-shaped profiles for
ChatGPT and Claude remote connectors (`chatgpt`, `claude` tool profiles). See
[Tool Profiles](../../README.md#tool-profiles) for exactly what each profile exposes.
