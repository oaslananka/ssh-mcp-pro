# SSH MCP Pro

Check the health of computers in your **SSH MCP Pro** account. Sign in with OAuth, choose **View only** and try:

- “Which of my computers are online?”
- “List my host aliases.”
- “Show uptime, load and disk usage for build-box.” (use your computer's name)

[1.38.0 walkthrough (1:42, MP4)](https://github.com/user-attachments/assets/9eb7ff09-8ca0-44e3-b0dc-dfbc1f4a90e2) with a local MCP client and synthetic data.

Browser tabs need the SSH MCP Pro extension. Computer operations need its local agent, and remote desktop needs a separate dashboard opt-in.

## Data this plugin sends

The plugin runs no local code and downloads nothing. It connects only to `https://ssh-mcp-pro.oaslananka.dev/mcp` over HTTPS.

A view-only connection sends the device alias you ask about and returns your device list, host aliases and OS, uptime, load and disk values. It never requests SSH keys, passwords or command output.

Wider grants, including existing ones, add tools. Requests can then carry file content, commands, and browser or desktop input. Claude can receive file content, logs, command output, screenshots and page text, plus cookies and history with browser **Full access**. The service records which tool ran, on which device and when, not what it returned; see [Privacy](https://ssh-mcp-pro.oaslananka.dev/privacy). Keep enrollment codes and SSH keys out of chat. Revoke access in the dashboard.

## Troubleshooting

- **Sign-in fails:** reconnect **ssh-mcp-pro** (`/mcp` in Claude Code).
- **Computer offline:** check its agent and network.
- **Computer not found:** check the account and the connection's permissions.
- **Permission missing:** reconnect and allow what you need, or change the device's settings in the dashboard.

[Terms](https://ssh-mcp-pro.oaslananka.dev/terms) · [Support](https://ssh-mcp-pro.oaslananka.dev/support)
