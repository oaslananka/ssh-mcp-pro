# SSH MCP Pro for Claude

## Claude Web and Cowork

For a direct connection, open [Customize → Connectors](https://claude.ai/customize/connectors), add a custom web connector and enter `https://ssh-mcp-pro.oaslananka.dev/mcp`. Select OAuth. Use Claude's published identity (CIMD) or automatic registration (DCR). The hosted callback is `https://claude.ai/api/mcp/auth_callback`. Choose **View only** on the consent page unless you want changes too.

For a plugin installation, upload a ZIP of the contents of [plugin/](plugin/) with `.claude-plugin/plugin.json`, `.mcp.json`, `README.md` and `skills/` at its root. The directory listing icon stays in the developer portal; do not bundle an image in this folder after the first published version. Connect **ssh-mcp-pro** on the plugin page. Both paths use the same remote server. For a directory submission select `apps/claude/plugin` as the plugin folder. The [remote connector submission](https://claude.com/docs/connectors/building/review-criteria) has a separate review.

Check that a view-only grant discovers nine tools, none of which changes anything, and that a wider grant discovers 17. Ask which devices are online, then request status for a specific online device. Verify account isolation, consent, token refresh and reconnect in Claude. Existing grants can expose more tools. Keep the current permissions of unrelated connections intact.

## Directory submission endpoint

Submit the directory connector with `https://ssh-mcp-pro.oaslananka.dev/mcp/devices`. This resource has its own OAuth protected-resource metadata and offers 17 device tools that each do one operation, never shell, desktop or browser control, even when a token carries wider scopes. A token issued for it is rejected by `/mcp`. Every tool carries a title and matching read-only or destructive hints, as the [review criteria](https://claude.com/docs/connectors/building/review-criteria) require.

The plugin package keeps `https://ssh-mcp-pro.oaslananka.dev/mcp`, the URL of its published version. The directory follows this repository and refuses a version whose server URL differs from the live one; while that refusal stands, it also refuses the organization's other submissions. Do not change the URL in `plugin/.mcp.json`.

Claude serves MCP Apps from a sandbox host derived from the server URL. The server declares it in `_meta.ui.domain` for Claude clients only, as the first 32 hex characters of the SHA-256 of the URL followed by `.claudemcpcontent.com`.

## Local profile

The legacy `claude-plugin.json` and the sibling `skills/` describe the local stdio profile. The local tools such as `ssh_hosts_list` and `ssh_policy_explain` have different names and inputs. Keep this profile separate from the hosted plugin. The repository root contains an independent Claude Code plugin.

## Validation

Run `pnpm run validate:claude-connector` and `pnpm run sync-version -- --check`. The hosted package follows [Claude's plugin structure](https://claude.com/docs/plugins/build). Test the uploaded plugin in Claude before submitting it through the [developer portal](https://claude.ai/directory/manage).

As of December 23, 2026, the hosted plugin is listed, but the remote MCP server still needs its own connector registration in the developer portal. Keep `publishReady` false until that pairing, live sign-in and review evidence are complete.
