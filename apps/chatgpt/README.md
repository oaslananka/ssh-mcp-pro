# SSH MCP Pro · ChatGPT and Codex

This directory provides validation scaffolding and readiness manifests for integrating `ssh-mcp-pro` with OpenAI ChatGPT and Codex environments following the official [OpenAI Plugins & MCP Server documentation](https://developers.openai.com/plugins).

OpenAI has unified developer tooling around the **Model Context Protocol (MCP)** and modern **ChatGPT Plugins**. Legacy Apps SDK paths redirect to the unified Plugin specifications.

## Architecture & Integration Paths

- **MCP Server Connection**: ChatGPT connects to `ssh-mcp-pro` using the Streamable HTTP transport at `https://<public-host>/mcp` or via local stdio runners (see [OpenAI MCP Server Guide](https://developers.openai.com/plugins/build/mcp-server) and [Quickstart](https://developers.openai.com/plugins/quickstart)).
- **ChatGPT UI / MCP Apps**: Compatible hosts that negotiate MCP Apps can render sandboxed read-only views for granted device lists (`list_agents`) and desktop screenshots (`desktop_screenshot`). Other clients still receive the ordinary structured/text tool result; an embedded view is not required to connect.
- **Authentication**: Production deployment requires OAuth 2.0 with JWKS verification; local development supports bearer token authentication.
- **Tool Profile**: The default ChatGPT connector profile (`chatgpt`) exposes read-only inspection (`ssh_hosts_list`, `ssh_host_inspect`, `connector_status`) and safe planning (`ssh_policy_explain`, `ssh_mutation_plan`). Mutation and interactive shell tools remain hidden unless explicitly allowed by operator policy.

## Portable plugin package (2026 universal format)

The portable package lives in [plugin/](./plugin/):

- plugin/plugin.json — canonical **ssh-mcp-pro** identity and OpenAI listing metadata
- plugin/mcp.json — remote Streamable HTTP server, OAuth via Dynamic Client Registration (DCR)
- plugin/assets/icon-512.png — the project icon

Create the upload ZIP from the contents of `apps/chatgpt/plugin/` so `plugin.json`, `mcp.json` and `assets/` are at the root. For a direct custom connection, use the hosted URL without uploading a ZIP. Confirm the exact callback shown in the OpenAI portal. Test authorization, refresh and reconnect in a separate connection before updating an existing listing.

The repository-root mcp.json serves **legacy MCP registry consumers** and is deliberately not replaced. The portable bundle has no embedded secrets, hooks, or invented registered plugin IDs.

For a direct connection in ChatGPT Plugins, select **Add custom MCP server** and enter https://ssh-mcp-pro.oaslananka.dev/mcp. Authenticate through remote OAuth. The packaged listing uses the narrower `/mcp/devices` resource and asks for its seven scopes: devices, status, logs, files and service restarts. The consent page preselects view-only access. Independently configured CLI/client profiles can request additional scopes under their existing policies. The candidate display name is **SSH MCP Pro**, the existing product brand. The current public listing retains its previous name until OpenAI approves and publishes the update. Preserve the existing listing ID, technical name and endpoint when preparing an update. Compare the saved package and tool inventory before changing a connection.

The OpenAI host may request broader scopes discovered from the remote OAuth server even when the plugin manifest defaults to read-only. During authorization, the SSH MCP Pro gateway offers an explicit **Read-only inspection (recommended)** option that restricts the token to the intersection of requested scopes and `hosts:read`, `agents:read`, `status:read`. Only selecting **All requested permissions** grants wider access. Existing grants are not automatically downgraded. To change an already-authorized client's scopes, revoke that account's grant from Cloud **AI clients** and reconnect. Existing full-capability clients continue to work when their requested scope is explicitly granted.

The hosted MCP server offers optional MCP Apps UI resources (`ui://ssh-mcp-pro/device-overview.html` and a desktop viewer). A host may not enable them, and a portable package does not prove that an **already published OpenAI listing** has been rescanned or upgraded. Verify authenticated connection, real host rendering, and the live tool inventory separately.

## Directory resource

The package connects to `https://ssh-mcp-pro.oaslananka.dev/mcp/devices`. It offers 17 device tools that each do one operation: device list and setup link, health, logs, files and service restarts. It never offers shell, desktop or browser control, whatever scopes a token carries, and it has its own protected-resource metadata at `/.well-known/oauth-protected-resource/mcp/devices`. A token issued for it is rejected by `/mcp`.

The published listing still connects to `/mcp`. Moving it to the new path keeps the origin but changes the URL and the OAuth resource, so use **Stage Update** in the portal, test the staged version, then publish. Current users sign in once more. `/mcp` and `/mcp/inspect` stay available for custom connections.

## Security Defaults

- Use read-only inspection as the default profile.
- Do not collect SSH private keys, passphrases, passwords, or bearer tokens through chat.
- Require user-managed host configs or pre-enrolled agent credential storage before connecting.
- Keep strict host-key verification active by default.
- Require host allowlists for app-visible use.
- Require policy authorization plus explicit user confirmation before executing remote changes or destructive operations.
- Require bearer/OAuth authentication and allowed-origin restrictions for non-loopback HTTP bindings.

## Validation & Local Testing

Run the local readiness check:

```bash
pnpm run validate:chatgpt-app
```

For a local ChatGPT connector dry-run that reads `.env` safely and validates public endpoints, allowed origins, profiles, host-key policies, and credentials:

```bash
pnpm run build
pnpm run start:chatgpt
```

The [OpenAI review cases](review-test-cases.json) contain five positive and three negative cases for the device tools at `/mcp/devices`. Their prompts name the sample device, service and file of the review sandbox. These are **prepared scenarios, not verified platform review runs**; run them in the portal and record the demo before submission.

## Compare the existing listing

Use complete authenticated `tools/list` JSON exports from the installed connection and an isolated candidate with equivalent grants. Combine all pages first. Keep exports private and outside version control. Exclude HTTP headers, credentials and tool results. Save the exports locally as `artifacts/openai-installed.json` and `artifacts/openai-candidate.json`. Delete the exports after comparison and before uploading any build artifacts.

```bash
node scripts/validate-chatgpt-app.mjs --compare-tools
```

The comparison checks the 23 installed names and reports added, missing and changed descriptors, including input and output schemas, annotations, OAuth scopes and UI metadata. A nonzero exit requires review. An unchanged inventory alone cannot establish that the tools work. Exercise each operation against disposable test devices, verify account isolation and record the results. The reviewer account now provides explicitly synthetic previews for the 23 listed tools with the three default inspection scopes. Verify that the scan contains all 23 names and disclose the simulation to reviewers. Production device tests remain separate.

The MCP enrollment tool now returns a dashboard link for owner confirmation. Review the changed response with clients before rollout. Device signatures, replay nonces and internal action identifiers stay on the server.

## Deployment & Submission

Before submitting an **update to the existing** ChatGPT plugin listing:

1. Verify the inventory and migration on the candidate first. Deploy only after rollback and data restoration checks, behind HTTPS with a verified public domain per [Plugin Packaging](https://developers.openai.com/plugins/build/plugins).
2. Configure dedicated HTTPS Privacy Policy and Terms of Service endpoints.
3. Review submission checklist and compliance with [OpenAI Plugin Review Guidelines](https://developers.openai.com/plugins/deploy/app-review) and [Plugin Guidelines](https://developers.openai.com/plugins/plugin-guidelines).
4. Verify the existing portal record, domain, OAuth reconnect and refresh, all test cases, UI rendering, privacy review, screenshots and an accessible walkthrough video. Keep `publishReady` false until every release check has evidence.

**Review status (December 17, 2026):** An earlier listing is already published in OpenAI Platform; this repository's v1.28.x portable package and hosted production connection are separate from that approved revision. A stale tool scan is not evidence of the latest production tool inventory. `publishReady: false` concerns **this updated package**, not whether the earlier listing exists. Do not change the saved listing, claim platform acceptance of new capabilities, or widen device scopes before validating the [isolated synthetic reviewer flow](../../docs/openai-reviewer-sandbox.md), current hosted release, OAuth reconnect and actual authorized MCP tool list. The domain challenge endpoint is enabled only with the exact portal-provided `SSH_MCP_OPENAI_DOMAIN_CHALLENGE` value.
