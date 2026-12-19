# SSH MCP Pro for Antigravity

Connect Antigravity to your SSH MCP Pro account to see which of your enrolled computers are online, list the SSH host aliases you can use, and read uptime, load and disk usage from a device you choose.

## Install

Validate the hosted Antigravity plugin directly from the repository subfolder:

```powershell
agy plugin validate https://github.com/oaslananka/ssh-mcp-pro/tree/main/apps/antigravity/plugin --strict
```

Install the hosted plugin from a local checkout or extracted `ssh-mcp-pro-antigravity-plugin-<version>.zip` release bundle:

```powershell
agy plugin install ./apps/antigravity/plugin
```

> **Note:** Running `agy plugin install https://github.com/oaslananka/ssh-mcp-pro` against the repository root installs the root local stdio plugin (`.claude-plugin/plugin.json` -> `npx ssh-mcp-pro`), not this hosted HTTPS plugin in `apps/antigravity/plugin`.

### OAuth authentication

When Antigravity asks you to sign in, approve the GitHub or Google sign-in on the SSH MCP Pro page. No manual client ID or client secret is needed:

- **Local Antigravity**: identifies itself with a Client ID Metadata Document (CIMD) at `https://antigravity.google/oauth/client-metadata.json` (`https://antigravity.google/oauth-callback`), which the hosted server verifies automatically.
- **Remote Agents**: uses OAuth Dynamic Client Registration (DCR) or pre-registration with callback `https://antigravity.google.com/oauth/callback`.

## What it can do

- List enrolled devices and their connection state.
- List SSH host aliases available to your account.
- Read basic system health from an online device.

Access is read-only by default. Each device keeps its own permission profile, and you can change what an AI connection may do in the SSH MCP Pro dashboard at https://ssh-mcp-pro.oaslananka.dev/dashboard.

## Privacy and support

- Privacy policy: https://ssh-mcp-pro.oaslananka.dev/privacy
- Support: https://ssh-mcp-pro.oaslananka.dev/support
- Source and issues: https://github.com/oaslananka/ssh-mcp-pro
