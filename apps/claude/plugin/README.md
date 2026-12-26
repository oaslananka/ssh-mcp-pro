# SSH MCP Pro

Ask Claude about your own computers and servers. See which are online, check their health, read logs and files, and make the changes you approve.

- “Which of my computers are online?”
- “Show uptime, load and disk use for build-box.”
- “Find the nginx config on build-box and explain it.”
- “Change the port to 8080 in that file. Show me the change first.”

## Start

1. Connect **ssh-mcp-pro** and sign in with Google or GitHub.
2. Choose **View only**, or allow changes.
3. No computer yet? Ask Claude for the setup link and follow the page.

## What it cannot do

It has no shell, screen or browser control. It reaches only the folders and services each device allows.

## Data this plugin sends

The plugin runs no local code. It connects only to `https://ssh-mcp-pro.oaslananka.dev/mcp/devices` over HTTPS. Requests carry the device name and what you ask for, such as a path, a search phrase or new file text. Claude receives device names, health values, log lines and file content. The service keeps operation records; see [Privacy](https://ssh-mcp-pro.oaslananka.dev/privacy). Keep passwords and SSH keys out of chat. Disconnect an app or device in the dashboard at any time.

## Troubleshooting

- **Sign-in fails:** reconnect **ssh-mcp-pro** (`/mcp` in Claude Code).
- **Computer offline:** check that it is on and has internet.
- **Not allowed:** change what AI apps may do on that device in the dashboard, or reconnect and allow changes.

Licence: AGPL-3.0-only. [Terms](https://ssh-mcp-pro.oaslananka.dev/terms) · [Support](https://ssh-mcp-pro.oaslananka.dev/support)
