# SSH MCP Pro

Check the health of computers enrolled in your **SSH MCP Pro** account from Claude. Connect the hosted server through OAuth and choose **Read-only inspection** to start. You can list devices and host aliases, then ask for uptime, load, or disk usage on an online computer. For example, ask “Which of my computers are online?”

[Watch the SSH MCP Pro 1.38.0 walkthrough (1:42, MP4)](https://github.com/user-attachments/assets/9eb7ff09-8ca0-44e3-b0dc-dfbc1f4a90e2). The video uses a local MCP client and synthetic data to demonstrate OAuth, device health checks, file and browser examples, and how to handle requests outside the granted permissions.

Dedicated browser tabs require the SSH MCP Pro browser extension (no computer app needed). Computer operations require the local SSH MCP Pro agent, and remote desktop viewing or control requires separate explicit opt-in in the dashboard.

This workflow needs no shell access or file permissions by default. Existing grants may include additional tools. Review permissions in the dashboard before connecting. Keep device enrollment codes and SSH keys out of chat.

## Data this plugin sends

The plugin runs no local code and downloads nothing. Its only network destination is the hosted MCP server at `https://ssh-mcp-pro.oaslananka.dev/mcp`, reached over HTTPS after you sign in with OAuth. Tool requests carry the device alias you ask about. Responses contain only your own account's device list, host aliases and health measurements (OS, uptime, load, disk). SSH keys, passwords and command output are never requested by the read-only workflow. Revoke access at any time from the SSH MCP Pro dashboard.

[Privacy](https://ssh-mcp-pro.oaslananka.dev/privacy) · [Terms](https://ssh-mcp-pro.oaslananka.dev/terms) · [Support](https://ssh-mcp-pro.oaslananka.dev/support)
