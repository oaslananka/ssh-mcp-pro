# AI marketplace requirements and status

Checked against the vendors' published documentation on 2026-12-17. Re-check these pages before each submission; they change often.

| Marketplace | Package in this repo | Validator | Official sources |
| --- | --- | --- | --- |
| Claude directory (connector + plugin) | `apps/claude/plugin` (`.claude-plugin/plugin.json`, `.mcp.json`, skills) | `pnpm run validate:claude-connector` | [Submission](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), [testing](https://claude.com/docs/connectors/building/testing) |
| ChatGPT apps / plugins | `apps/chatgpt/plugin` (`plugin.json`, `mcp.json`, assets) | `pnpm run validate:chatgpt-app` | [Submission](https://developers.openai.com/apps-sdk/deploy/submission), [guidelines](https://developers.openai.com/apps-sdk/app-guidelines) |
| Google Antigravity plugins | `apps/antigravity/plugin` (`plugin.json`, `mcp_config.json`, skills) | `pnpm run validate:antigravity-plugin` (also runs `agy plugin validate --strict` when `agy` is installed) | [Build plugins](https://antigravity.google/docs/build-plugins), [CLI plugins](https://antigravity.google/docs/cli/plugins) |

`pnpm run verify:local` runs all three validators.

`pnpm run submit:kit` builds the verified upload ZIPs and a one-page checklist for all three; see [submission-kit.md](submission-kit.md).

## What the code already satisfies

- Remote Streamable HTTP MCP endpoint at `https://ssh-mcp-pro.oaslananka.dev/mcp`, OAuth 2.0 with PKCE S256, Dynamic Client Registration, protected-resource metadata and `401` + `WWW-Authenticate` discovery. Any HTTPS redirect URI is accepted at registration, which covers `https://claude.ai/api/mcp/auth_callback`, the ChatGPT connector callbacks and both Antigravity callbacks (`https://antigravity.google/oauth-callback`, `https://antigravity.google.com/oauth/callback`).
- Every tool has a title and explicit `readOnlyHint`, `destructiveHint`, `openWorldHint` booleans (`src/remote/mcp-tool-annotations.ts`, covered by `test/unit/remote-mcp-tools.test.ts`). Tool names are well under 64 characters. There is no generic HTTP-style tool that mixes safe and unsafe methods.
- Privacy policy, terms and support pages are served over HTTPS (`/privacy`, `/terms`, `/support`).
- Claude plugin: name, version, author, description and license in the manifest, a README of 40+ words, a skill, no embedded credentials, remote `type: http` server.
- ChatGPT plugin: display name 11/30 characters, subtitle 26/30, all four policy URLs, exactly 5 positive and 3 negative review test cases, one remote MCP server with `oauth` + `dcr`, no headers or secrets, `/.well-known/openai-apps-challenge` route for domain verification.
- Antigravity plugin: kebab-case `name`, `displayName`, 120-160 character description, `version`, bundled square logo, 3 suggested prompts, `author`, license, one remote server using Dynamic Client Registration, skill name equal to its folder.

## Steps only you can do (cannot be automated or verified from the repo)

These remain in each vendor's dashboard. `publishReady` in the readiness files stays `false` until they are done.

1. **OpenAI:** verified publisher identity; domain-verification token in `SSH_MCP_OPENAI_DOMAIN_CHALLENGE`; a **demo recording URL** (`extensions["com.openai"].review.demo_recording_url`, required for MCP review); a reviewer account with sample data and no MFA; run all 5 positive cases with it before submitting. Set `demoRecordingPrepared` to `true` in `apps/chatgpt/app-readiness.json` afterwards.
2. **Claude:** submit at `claude.ai/directory/manage` (MCP connector, then Plugin bundle); run every tool through MCP Inspector first; provide a sandbox test account if the review is escalated; the plugin repository must be public to publish.
3. **Antigravity:** listing in the partners marketplace is by the Google partner intake form (no self-serve review process is documented). Direct installs already work: `agy plugin install https://github.com/oaslananka/ssh-mcp-pro` points at the repo; point it at `apps/antigravity/plugin` or publish that folder as its own repository.
4. **Chrome Web Store dashboard:** the Privacy tab permission justifications are entered by hand. Use the permission list in [browser-extension-stores.md](browser-extension-stores.md).
