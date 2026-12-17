# SSH Device Control for Antigravity

Connect Antigravity to your SSH MCP Pro account to see which of your enrolled computers are online, list the SSH host aliases you can use, and read uptime, load and disk usage from a device you choose.

## Install

```powershell
agy plugin install https://github.com/oaslananka/ssh-mcp-pro
```

The plugin lives in `apps/antigravity/plugin`. When Antigravity asks you to sign in, approve the GitHub or Google sign-in on the SSH MCP Pro page. Antigravity registers itself automatically (OAuth Dynamic Client Registration), so no client ID or secret is needed.

## What it can do

- List enrolled devices and their connection state.
- List SSH host aliases available to your account.
- Read basic system health from an online device.

Access is read-only by default. Each device keeps its own permission profile, and you can change what an AI connection may do in the SSH MCP Pro dashboard at https://ssh-mcp-pro.oaslananka.dev/dashboard.

## Privacy and support

- Privacy policy: https://ssh-mcp-pro.oaslananka.dev/privacy
- Support: https://ssh-mcp-pro.oaslananka.dev/support
- Source and issues: https://github.com/oaslananka/ssh-mcp-pro
