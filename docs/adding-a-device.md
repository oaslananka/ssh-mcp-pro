# Adding a device (agent enrollment)

This guide explains the professional, repeatable way to connect a new
machine ("device") to the ssh-mcp-pro control plane. You never edit the
database by hand — every device is onboarded with a one-time enrollment
token and a chosen capability profile.

## Mental model

- The **control plane** is the always-on HTTP/WebSocket service that ChatGPT
  (or any MCP client) talks to. It holds the agent registry, policies, and
  the audit log.
- An **agent** is a small outbound process running on each device. It dials
  the control plane over WebSocket and executes only the actions its policy
  allows. Devices never accept inbound connections.
- A **profile** is the capability set granted to an agent. It is chosen when
  the enrollment token is created, and can be changed later without
  re-enrolling.

## Profiles

| Profile      | Capabilities                                              | Use it for                       |
| ------------ | -------------------------------------------------------- | -------------------------------- |
| `read-only`  | host/system/log/audit read                               | Monitoring, safe default         |
| `operations` | read + service management + docker + file read           | Day-to-day administration        |
| `full-admin` | everything, including `shell.exec` and `sudo.exec`       | Full remote control of a machine |

Start with the least privilege a device needs. You can raise the profile
later (see [Changing a policy later](#changing-a-policy-later)).

## Quickest ways in

- **While connecting an AI app.** An account without a computer is asked to add
  one before returning to the app: run the shown command, approve the device,
  and leave it checked to share it with that app. Skipping is allowed.
- **One command.** `npx --yes ssh-mcp-pro@latest remote` enrolls with the hosted
  service on first run and opens browser approval. Add `--server <url>` for your
  own control plane. It runs in the foreground; use the installer below for
  startup at login.

The install command keeps the agent up to date by itself when a recent GitHub
CLI is installed on that computer (Linux and Windows); see
[Automatic stable updates](agent-runtime-config.md#automatic-stable-updates-native-supervised-agent).
Otherwise, and for `remote`, updates are manual and the dashboard shows how to
turn automatic updates on.

## Step 1 — Create an enrollment token

### Option A: From the web dashboard (recommended)

On a deployed control plane with HTTPS and OAuth configured:

For a new Windows, Linux or macOS device with a browser, choose its OS on
**Add Device**, copy the recommended setup command, and run it on that
device. Open the printed approval URL in a browser on the same device,
choose the initial profile, approve, and wait for the device to appear
Online. The advanced Node CLI requires Node 24.24.0 or newer and runs in
the foreground. For an already enrolled device, use **Recover connection**
on the Devices page instead; the browser installer refuses to replace an
existing identity.

For another device without a local browser:

1. Open its HTTPS URL and choose **Sign in with GitHub** or **Sign in with Google**.
2. Select **Add Device**, open **Custom enrollment & approvals**, enter the device alias, and choose a capability profile.
   Start with `read-only` unless you need additional permissions.
3. Choose **Generate setup commands**. The dashboard creates a short-lived,
   one-time token and displays **Linux**, **Windows**, and **npm** commands.
4. Copy the command for the target device and run it there. The Linux and
   Windows installer commands install the agent, enroll it, and configure
   startup; the npm command only enrolls and starts the process in that shell.

Treat a generated command as a secret: it contains a one-time enrollment
token. Do not share it in tickets, logs, chat messages, or screenshots. If
the token expires, generate a new one in the dashboard.

### Option B: From the HTTP API (automation)

For an OAuth access token carrying the `agents:admin` scope:

```bash
curl -sS -X POST "https://your-control-plane.example.com/api/agents/enrollment-tokens" \
  -H "Authorization: Bearer <admin-access-token>" \
  -H "Content-Type: application/json" \
  -d '{"alias":"office-pc","requested_profile":"read-only"}'
```

The response includes `enrollment_token` and `commands.npm` / `commands.run`.
The npm commands do not install a background service. To install and
register a persistent service, use the platform installer in Step 2 with
that one-time token.

### Option C: From an authenticated MCP client

If your authenticated connector has the `agents:admin` scope, call
`create_enrollment_token` with an alias. The response contains a
`dashboard_url` and `requires_confirmation: true`. Follow that link, sign in
to your own dashboard, verify the alias, and choose permissions there.
The link cannot set the access profile or enroll a device. Older clients
can still send labels and a requested profile, but those fields have no
effect on this handoff. Clients that previously consumed a token from the
tool result must direct the user to the dashboard instead. The authenticated
HTTP API in Option B still returns a token. Keep it out of chat.

## Step 2 — Run the bootstrap on the new device

The Linux/Windows bootstrap installs the package, enrolls the machine, and
registers startup so the agent reconnects after restarts. On Linux/WSL,
the user-mode installer automatically installs verified **Node 26 LTS** into
the user's private directory if Node.js/npm is missing or too old. It checks
the official Node.js release signature and SHA-256 checksum before using the
binary; no sudo, system-wide Node changes or additional commands are needed.
For a system-wide service it uses a trusted system Node, or installs the same
verified Node 26 into the root-owned `/opt/ssh-mcp-pro`. On Windows, if Node.js is missing, the installer attempts to install
the official Active LTS through Windows Package Manager (WinGet). The
dashboard-generated command is the shortest path; the manual commands below
are alternatives if you already have a one-time token.

### Linux / WSL

**Same-device browser setup (recommended for Linux/WSL with a browser):**

From the authenticated dashboard's **Add Device** tab, copy the
**Linux / WSL: Set up with your browser** command and run it in the
device's own terminal. It installs a verified user-local Node LTS if needed,
installs the agent and prints an HTTPS approval link. Open that link in a
browser on the **same device** (including a Windows browser that can reach
WSL loopback), sign in, choose the initial policy and click **Approve This
Device**. The one-time enrollment token is handed directly to the agent's
temporary `127.0.0.1` listener; it is never copied to a chat, terminal
argument or browser URL. The listener accepts only the control-plane origin
plus a random one-time link challenge and expires after 10 minutes. Browser
privacy/localhost network protections must allow the connection. If the
browser is on another machine, use the existing manual command instead.

For **headless or remote-only devices**, the existing manually generated
one-time token and installation command remain supported:

```bash
curl -fsSL https://raw.githubusercontent.com/oaslananka/ssh-mcp-pro/main/scripts/install-agent.sh -o install-agent.sh
bash install-agent.sh \
  --server https://your-control-plane.example.com \
  --token <one-time-token> \
  --alias office-pc
```

This creates a **user** systemd service and enables linger. On a normal
Linux installation, that lets the agent survive logout and start with the
systemd user manager at boot. **WSL is different:** Microsoft documents that
systemd services do **not** keep a WSL instance alive. Windows can shut down
an idle WSL instance even when the service is enabled and `Linger=yes`.
For an always-on agent on a Windows PC, use the **native Windows installer**
below instead. Only use WSL as a persistent agent host if you deliberately
configure and verify its Windows-side startup/lifetime behavior; the Linux
installer does not silently create a Windows task or disable WSL idling.
See [Microsoft's WSL systemd documentation](https://learn.microsoft.com/en-us/windows/wsl/systemd).

If enabling linger is denied, the installer reports **incomplete setup**
instead of claiming success: even on ordinary Linux, the running agent may
disconnect when the user logs out. Ask an administrator to run
`sudo loginctl enable-linger <linux-username>`, then verify
`loginctl show-user <linux-username> -p Linger` reports `Linger=yes`.
This repair does **not** require a new enrollment token.

**As root**, for example on a server, the same token command installs a
system-wide service instead. With `sudo` the service runs as the user who
called it, otherwise as root; the access profile you chose still limits what an
AI app can do. If they are missing, the installer adds the distribution packages
needed to verify and run Node (`gpgv`, `xz`, `libatomic`) with apt or dnf.
Without systemd the agent is set up but not started, and the installer prints
the command that starts it. The browser setup command does not run as root:
use the token command on a server, or your normal user on a desktop.

### If the setup stops

The approval page says why and what to do, and you can press the button again
at once, also with the same name: an approval that no computer completed is
replaced. The computer sends the page only a fixed code such as
`folder_permissions`, never a message, path or key.

### Windows (PowerShell)

```powershell
Invoke-RestMethod https://raw.githubusercontent.com/oaslananka/ssh-mcp-pro/main/scripts/install-agent.ps1 -OutFile install-agent.ps1
& ([scriptblock]::Create((Get-Content -LiteralPath ./install-agent.ps1 -Raw))) -Server 'https://your-control-plane.example.com' -Token '<one-time-token>' -Alias 'office-pc'
```

This registers a Scheduled Task that runs the agent at logon and restarts it
on failure. The dashboard's Windows one-liner is preferred: it downloads from
your authenticated HTTPS control plane and uses an in-memory script block,
so no machine-wide PowerShell execution-policy change is needed. The
installer invokes npm and the agent through their `.cmd` wrappers to avoid
blocked npm/agent `.ps1` shims. Review the installer source and only use a
trusted server. If Node.js is missing, WinGet will download and install
`OpenJS.NodeJS.LTS` from its official `winget` source, potentially prompting
for Windows administrator approval (UAC). Nothing bypasses that prompt. The
installer refreshes its own PATH and continues automatically when Node is
available. If WinGet is unavailable or the user declines installation, the
script exits with actionable guidance to install Node LTS from
https://nodejs.org/en/download and rerun the command. An *outdated* Windows Node
installation is not silently upgraded. On Linux/WSL, the user-scope fallback
also requires curl, tar, SHA-256 and GPG signature-verification tools; it
reports missing prerequisites rather than running unverified downloads.
The Node runtime and npm-installed agent are kept under
~/.local/share/ssh-mcp-pro/, outside system locations.

### Repair an existing Windows agent task

Earlier Windows installations may still have Task Scheduler's default 72-hour
process limit even though new installations now set unlimited runtime. If your
existing agent disconnects after a long uptime, open **administrator PowerShell**
and approve the normal UAC prompt. Run this **without re-enrolling**:

```powershell
Invoke-RestMethod https://raw.githubusercontent.com/oaslananka/ssh-mcp-pro/main/scripts/repair-agent-task.ps1 -OutFile repair-agent-task.ps1
& ([scriptblock]::Create((Get-Content -LiteralPath ./repair-agent-task.ps1 -Raw)))
```

The repair does not require a new enrollment token, does not reinstall Node or
npm, and does not restart the running agent. It verifies that the task runs
`ssh-mcp-pro-agent.cmd run`, then changes only `ExecutionTimeLimit` from
`PT72H` to `PT0S`. If the task already has unlimited runtime, it succeeds
without changes. If permissions are insufficient or the task looks unfamiliar,
it stops and reports an error instead of bypassing UAC or overwriting settings.
The existing restart-on-failure policy is preserved.

For a fully headless host that must run before any user logs in, run the agent
under a service manager such as NSSM instead.

## Step 3 — Verify

On the device:

```bash
ssh-mcp-pro-agent status
```

It prints the agent id, alias, server, and active profile. This checks local
enrollment, **not** live connectivity. In the dashboard, open **Enrolled
Devices** and verify the device reports **Live Online**. The audit log
should contain `enrollment_token_created` and `agent_connected`.

## Find files after connecting a device

Once a device is **Live Online** with an `operations` or explicitly
file-read-enabled policy, you can ask your MCP client:

> Find JSON configuration files on my connected device.

The hosted `file_search` tool needs the device alias and a `name_pattern`
such as `*.json` or `config`. You do not need to know the complete file path.
It searches the local policy's allowed folders by default, or you can specify
an allowed `root_path` to narrow the search. Results contain file paths only,
not file contents; use `file_read` to inspect a selected file afterward.

Searches default to depth 3 and up to 20 matches. At most 2,000 entries,
128 directories, depth 5 and 50 matches are considered per invocation.
Hidden files are excluded unless requested. The response marks incomplete
searches as truncated; narrow the root or pattern for more precise results.
The agent skips symbolic links and does not search paths denied by its local
policy. Read-only profiles do not gain file access automatically.

## Find a setting inside a file without knowing its location

When `files.read` is enabled, you can ask your AI client:

> On my connected device, find which configuration file contains
> `mode=advanced`, and show me where it appears.

The hosted `file_content_search` tool accepts `agent_id_or_alias` and a
literal `query`. It searches locally allowed folders, returning one matching
line number and a short snippet **per file**; it never edits files. You can
optionally restrict the filename with `name_pattern` (e.g. `*.ini`) or an
allowed `root_path`. The query is plain text, **not a regular expression**,
and is case-insensitive by default unless `case_sensitive: true` is passed.

One search examines at most 128 files of up to 128 KiB each, traverses at
most 128 directories and 2,000 entries, and returns at most 50 matches
(default 20). Depth defaults to 3 (maximum 5). Binary/invalid UTF-8 and
oversized files are skipped, hidden paths are excluded unless explicitly
requested, and symbolic links are not followed. A `truncated: true` result
means the scan or output limit was reached: narrow the filename/root and
search again. Long files can instead be inspected with paged `file_read`.

The control plane masks the search phrase in stored action metadata.
Matched snippets are still sent to the authenticated AI client, so avoid
requesting secrets or credentials unless they are genuinely needed.

## Preview and apply one precise file edit

On an authorized device, clients with **both** `files.read` and
`files.write` can call `file_replace` instead of overwriting a whole file.
Give it an existing path, an exact `old_text` snippet and a `new_text` value.
The default `dry_run: true` returns a short diff and `before_sha256`
**without changing the file**.

To apply, call the same tool with `dry_run: false` and
`expected_sha256` equal to the preview's `before_sha256`. It replaces
**exactly one** occurrence, stages the new content as a temporary file,
checks the file hash again just before replacing the original, and reports
`FILE_CONFLICT` if it has changed. Reinspect/repreview after a conflict.
This is a best-effort optimistic stale-write check, **not** an atomic
compare-and-swap guarantee against concurrent external writes.

The agent refuses ambiguous/missing matches, non-UTF-8 text, files over
1 MiB and edits that exceed its output limits. Files outside the local
allowlist and read-only profiles cannot use this tool. Normal
`file_write` remains unchanged for full-file edits.

## Follow a long-running command without keeping a terminal open

When the agent's `shell.exec` capability is enabled, you can ask an AI
client: *"Start the test runner on my enrolled device, show its output, send
input if it asks, and stop it when I tell you."* The agent exposes four
tools that operate on a **user-owned process session**:

1. `process_start`: provide `agent_id_or_alias` and `command`, optionally
   `cwd` and `max_runtime_seconds` (1–600; default 300). Save the returned
   `process_id`; the command runs on that device, not on the cloud server.
2. `process_read`: supply the same agent and process ID, plus a `cursor`
   (start at 0). It returns status, exit code, a bounded list of stdout/stderr
   chunks, and `next_cursor` for the next read.
3. `process_input`: send short stdin text or close stdin. Do not type
   passwords/tokens into shell commands or client conversations.
4. `process_stop`: terminate the process and its descendants when finished.

Sessions do not survive agent restart, disconnection or permission revocation.
A device supports up to four simultaneous managed processes; runtime and
output memory are bounded. When output exceeds the local 64 KiB ring buffer,
`dropped_before_cursor` indicates earlier content that can no longer be
retrieved. Finished process results are retained for at most two minutes.

The control plane masks managed command and stdin payloads in durable action
metadata; the AI client may still receive and display command output. This
tool does not elevate shell permissions or bypass the local device policy.

## Sharing a device with an AI connection

When you authorize an AI app, **All my devices** is selected by default and
also covers devices you enroll later. To limit a connection, open **AI
clients** in the browser workspace, select the devices for that individual
OAuth connection, and select **Save device access**. Newly enrolled devices are
shared automatically only with connections set to **All my devices**.
To stop a single AI's access, use **Disconnect this AI** instead of globally
revoking the device.

See [Manage AI connection device access](ai-device-access.md) for the legacy
connection migration behavior and effective permission boundaries.

## Changing a policy later

Capabilities are server-authoritative and pushed live to a connected agent —
you do **not** re-enroll to change them. Use the proper management path so
the change is validated and audited:

```bash
curl -sS -X PATCH "https://your-control-plane.example.com/api/agents/<agent-id>/policy" \
  -H "Authorization: Bearer <admin-access-token>" \
  -H "Content-Type: application/json" \
  -d '{"policy":{"profile":"full-admin"}}'
```

or call the `update_agent_policy` tool from an admin-scoped connector. The
control plane sends a signed `policy.update` to the running agent; no restart
is required when that update is accepted. For an updated policy, the control
plane also resends a fresh signed snapshot when the agent reconnects, before
its ready acknowledgement. An agent running the strict policy-version check
rejects requests for any version it has not applied. The unsigned ready
message itself never authorizes a policy change.

Upgrade the control plane first, then the agents. The dashboard distinguishes
the configured policy version from the last signed report of the policy
actually loaded by the agent. **Verified applied** means both the version and
the policy digest match on the current authenticated connection. **Not yet
verified** means the last report differs; **Application unknown** means no
valid report is available (including offline or older agents). Reconnection
requires fresh evidence. The API and \`list_agents\` report
\`policy_version\`, \`applied_policy_version\` (null if unknown), and
\`policy_application_state\` (\`applied\`, \`pending\`, or \`unknown\`).

An older agent can continue using its existing signed update protocol, but
cannot prove application to the server. Check the local activity log, update
or reconnect the agent if needed; do not increase permissions to make an
action work. An already-current agent may reject a resent snapshot as not
newer without changing its policy.

> Do not edit `data/sshautomator.db` directly to change capabilities. The
> database is an implementation detail; the API and tools are the supported
> interface and they keep the audit trail intact.

## Troubleshooting

- **`shell.exec` denied / tool call fails**: verify the AI connection's scope,
  device selection and the device's applied policy. Read-only agents
  intentionally cannot run shell commands. Prefer the narrowest policy and
  connection grant that supports the intended task; do not switch to Full
  Admin just to resolve a denied request.
- **Agent shows offline**: open **Recover connection** on the device card and
  copy the command for its existing service. Run it on the target computer as
  the account that installed the agent. Choose the user or system service on
  Linux according to your original installation. The dashboard cannot send
  commands to an offline agent. Check that the computer is awake, that it can
  reach the control plane over HTTPS, and then refresh the device list. Use
  `ssh-mcp-pro-agent status` and `ssh-mcp-pro-agent logs --tail 80` locally if
  the connection does not return. Do not delete or re-enroll an existing
  device just to restart its service.
- **Enrollment fails with an expired token**: tokens are single-use and
  short-lived. An unused, never-connected pending device is removed after its
  token expires, by the control plane's existing periodic cleanup (once per
  minute). You can then generate a fresh command with the same alias; if the
  alias is still reserved, refresh the device list after the next cleanup.
  Already enrolled or revoked devices and the security audit remain intact.
- **WebSocket error on start**: confirm Node 24.24+ or 26+, DNS/TLS
  connectivity to the configured server, and that the agent has not been revoked.
