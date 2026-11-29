# Agent Runtime Configuration

This document gives copyable configuration examples for running `ssh-mcp-pro` from popular MCP-capable agent runtimes.

## Claude Code

The repository includes `.claude-plugin/plugin.json`, `.mcp.json`, and product skills under `skills/`.

```bash
claude plugin validate .
claude --plugin-dir .
```

## Codex CLI

Copy `.codex/config.example.toml` into your Codex config and adjust environment values if needed.

## VS Code / GitHub Copilot

Use `.vscode/mcp.example.json` as a workspace MCP configuration example.

## OpenCode

Copy `opencode.example.jsonc` to `opencode.json`, or merge the `mcp` block into an existing OpenCode config. OpenCode skills are mirrored under `.opencode/skills/`.

## Generic MCP clients

```bash
npx ssh-mcp-pro
```

## Safety

`ssh-mcp-pro` can affect remote systems. Treat privileged, destructive, service-affecting, or persistent changes as requiring explicit human approval.

## Update verification (local preflight)

Run on the device with its normal operating-system user:

~~~bash
ssh-mcp-pro-agent update check
ssh-mcp-pro-agent update verify
~~~

The first command reports the installed and latest published stable versions
using the official GitHub release and npm registry. It rejects downgrades,
drafts, prereleases, missing release digests and mismatched package metadata.
Discovery alone does not establish provenance.

The second command downloads the exact npm tarball into a private temporary
directory, checks its size and SHA-256/SHA-512 digests, and uses an installed,
trusted GitHub CLI (authenticated for public GitHub) to verify the signed
release-workflow attestation against the exact source commit on main.
The temporary artifact is removed after verification. Network failures,
rate limits and unavailable attestations fail closed.

Both commands are local, opt-in diagnostics. Neither installs a package,
modifies enrollment or policy, stops the agent service, or activates a new
version. Package provenance does not verify the installed dependency tree.
Automatic activation and rollback require a separately validated lifecycle
and are not enabled by these commands.
