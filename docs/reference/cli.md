# CLI Reference

ssh-mcp-pro installs two binaries (see `bin` in [package.json](../../package.json)):

- `ssh-mcp-pro` — the MCP server itself.
- `ssh-mcp-pro-agent` — the remote control-plane agent (see
  [docs/remote-mcp-hardening.md](../remote-mcp-hardening.md)).

## `ssh-mcp-pro`

Source of truth: [src/cli.ts](../../src/cli.ts).

| Flag / subcommand | Effect |
| --- | --- |
| (no args) | Starts the server over stdio transport (default) |
| `stdio` | Explicitly selects stdio transport |
| `http` | Selects the Streamable HTTP transport |
| `web` | Starts the loopback-only local dashboard at `http://127.0.0.1:3000` |
| `doctor` | Runs read-only local diagnostics for Node.js, SSH, agent enrollment, and desktop readiness |
| `doctor --json` | Prints the same diagnostics as JSON and exits nonzero when the report is not ok |
| `agent [...]` | Delegates all remaining arguments to the agent CLI (see below); consumes the rest of `argv` |
| `--help`, `-h` | Print help and exit |
| `--version`, `-v` | Print version and exit |
| `--stdio` | Forces stdio transport |
| `--transport=stdio` \| `--transport=http` | Explicit transport selection |
| `--host <value>` | HTTP bind host (overrides `SSH_MCP_HTTP_HOST`) |
| `--port <value>` | HTTP bind port (overrides `SSH_MCP_HTTP_PORT`) |
| `--bearer-token-file <path>` | Bearer token file for HTTP auth (overrides `SSH_MCP_HTTP_BEARER_TOKEN_FILE`) |
| `--enable-legacy-sse` | Enables the deprecated HTTP+SSE bridge (overrides `SSH_MCP_ENABLE_LEGACY_SSE`); see [migration guide](../../MIGRATION.md#migrate-legacy-httpsse-clients-to-streamable-http) |
| `--tool-profile <name>` | Selects a tool exposure profile (overrides `SSH_MCP_TOOL_PROFILE`) — see [Tool Profiles](../../README.md#tool-profiles) |
| `--connector-credential-provider <name>` | Selects a connector credential provider (overrides `SSH_MCP_CONNECTOR_CREDENTIAL_PROVIDER`) |
| `--no-stdio` | Unsupported/internal flag; do not rely on it |

Unknown flags are ignored rather than rejected, so that MCP clients invoking the binary
with extra arguments don't break the server.

## `ssh-mcp-pro-agent`

Source of truth: [src/remote/agent-cli.ts](../../src/remote/agent-cli.ts).

| Command | Effect |
| --- | --- |
| (no args), `help`, `--help`, `-h` | Print usage and exit successfully |
| `--version`, `-v` | Print the installed package version and exit |
| `enroll --server <url> --token <token> [--alias <alias>]` | Exchange a one-time enrollment token and save agent credentials |
| `run [--verbose] [--show-commands] [--show-output]` | Connect the agent; optional console-only, best-effort redacted diagnostic previews (see [Agent Activity Monitor](../agent-activity-monitor.md)) |
| `status` | Show local enrollment and current policy, not live connectivity |
| `logs [--tail 60] [--follow]` | Read agent activity logs; `--follow` streams updates |
| `install-service` | Print platform service setup guidance; does not install anything |
| `stop [--dry-run \| --yes] [--json]` | Preview, or with `--yes` stop the agent service. Changes nothing without `--yes` |
| `uninstall-service [--dry-run \| --yes] [--purge-local] [--json]` | Preview, or with `--yes` stop and remove the agent service. Local enrollment files and keys are kept unless `--purge-local` is added |

Supervised agent updates are local maintenance commands; see
[Agent Runtime Configuration](../agent-runtime-config.md) before running them.

| Command | Effect |
| --- | --- |
| `update status` | Show recorded update state without changing anything |
| `update install-systemd \| install-windows` | Install the supervised service with automatic stable updates on a device without one |
| `update auto-enable \| auto-disable \| auto-status` | Change or show the local automatic update preference |
| `update recover-systemd --maintenance LEASE_ID` | Authorize one recovery of a stopped Linux supervisor |
| `update refresh-systemd --maintenance VERSION` | Move a stopped Linux supervisor entry to a published release |

Unknown commands fail with a nonzero exit code. For a persistent service, use the
[platform bootstrap installer](../adding-a-device.md#step-2--run-the-bootstrap-on-the-new-device).
`install-service` is advisory and does not install anything. `stop` and `uninstall-service` only
preview unless you pass `--yes`. Neither unlinks the device in the cloud: also revoke or remove it
in the dashboard (an OAuth grant and the device record are separate from the local service).
Browser native-messaging host files are not part of this command; remove them with
`ssh-mcp-pro-agent browser uninstall --browser all`.
Treat enrollment tokens as secrets and never paste them into issues or logs.
