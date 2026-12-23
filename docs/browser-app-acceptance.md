# Browser access in AI apps

Reviewed against platform documentation on 17 December 2026. This is a release checklist. Store approval and live end-to-end acceptance are separate from local package validation.

Use the hosted Streamable HTTP endpoint `https://ssh-mcp-pro.oaslananka.dev/mcp` with user authorization. Keep public inspection and reviewer sessions read-only. For a personal connection verify the client actually requests browser scopes (`browser:read`, `browser:control`). Confirm that discovery exposes browser tools only after authorization. Never embed a fixed user credential in an app package.

## Independent client acceptance tracks

Track each client independently. A passing check on a custom ChatGPT MCP connection is **not** acceptance evidence for the official ChatGPT directory listing or for Claude.

| Track | Identity & Scopes | Verification status & requirements |
| --- | --- | --- |
| Official ChatGPT app (SSH MCP Pro) | Use the existing directory entry for the SSH MCP Pro branding update. The new name still needs review. Default scopes remain `hosts:read`, `agents:read`, `status:read`. | Package validated locally (`pnpm run validate:chatgpt-app`). Catalog submission, directory review, and incremental browser-scope verification require separate portal action and user release approval. |
| Custom ChatGPT MCP connection | Connects directly to `https://ssh-mcp-pro.oaslananka.dev/mcp` via OAuth using the discovered registration method. Supports `browser:read` and `browser:control` when granted during authorization. | Verify on a clean test profile with `https://example.com/` (returns `"Example Domain"`). Confirm read-only connections are never silently upgraded or merged with browser-enabled connections. |
| Claude connector (`SSH MCP Pro`) | `apps/claude/plugin/.claude-plugin/plugin.json` uses `displayName: "SSH MCP Pro"` and connects to `https://ssh-mcp-pro.oaslananka.dev/mcp`. | Package validated locally (`pnpm run validate:claude-connector`). Live Web connector OAuth + browser tool test and directory portal submission require separate user verification. |
| Gemini (custom apps) | [Custom apps](https://support.google.com/gemini/answer/17209137) require eligible personal US accounts, age 18+, English, and Gemini History enabled. | Verify [OAuth with PKCE](https://developers.google.com/connected-apps/mcp/oauth) and tool discovery separately. CLI results do not establish web acceptance. |

## Brand icon surface audit

All packaged PNG assets (`apps/chatgpt/plugin/assets/icon-512.png`, `apps/claude/directory-icon.png`, `apps/antigravity/plugin/assets/logo.png`, `assets/brand/icon-512.png`, `assets/ssh-mcp-pro-icon.png`, and `apps/browser-extension/icons/icon-{16,32,48,96,128}.png`) and MCP `serverInfo.icons` + per-tool `icons` (`https://ssh-mcp-pro.oaslananka.dev/brand/icon-512.png`, `512x512`, `image/png`) are verified in automated tests. The hosted Claude plugin folder stays text-only.

| Surface | Controlled by | Notes |
| --- | --- | --- |
| App directory / catalog card | Plugin manifest (`logo`) | Uses `./assets/icon-512.png`. Requires portal submission to update published listing. |
| Message composer | Plugin manifest (`composerIcon`) | Uses `./assets/icon-512.png`. Verify in both light and dark themes. |
| Tool execution row (`@` glyph) | Host client UI (ChatGPT) | Server sends MCP `serverInfo.icons` and per-tool `icons`, and plugin supplies `logo` + `composerIcon`. ChatGPT currently renders a generic `@` glyph in some tool-call rows regardless of MCP `icons`. Treat this as a host-platform limitation unless updated by OpenAI; attach redacted screenshot + client version if filing feedback. |
| Result / MCP App view | Server MCP App HTML | Uses SSH MCP Pro brand assets served from `/brand/`. |

## Required release evidence

- Install the signed previous release in an isolated profile. Upgrade to the combined package (`action.default_popup: "direct/popup.html"`). Confirm that no cloud connection starts until pairing, legacy v1 profile-wide sites are quarantined for one-time review rather than copied across apps, and optional local tab sharing still works. Repeat with the native helper absent.
- Use two accounts with the same computer name. Confirm independent browser profiles, two same-family profiles, per-connection defaults, computer-only removal, grouped revocation, and full cancellation after site permission removal.
- Test with two AI clients against a synthetic HTTPS page. Confirm app-scoped site isolation: App A can open 10 consecutive new tabs on an approved site with 0 repeated product prompts, while App B cannot reuse App A's site grant even if browser host permission exists. Check cross-site redirects, subdomains, paused mode, browser restart, network interruption, stale page references, and revocation. Do not use real credentials, personal pages, or purchases.
- Verify that screen and system actions stay disabled on browser profiles and that desktop view-only mode rejects mouse/keyboard input on both server and agent.
- Validate the optional Windows startup task after sign-in with the packaged release; confirm online-but-disabled tasks report `"Currently connected. May not start automatically next time you sign in to Windows."` with local `"Repair startup"` guidance and never claim startup is verified before an actual sign-in proof.
- Record browser and extension versions, server revision, platform account eligibility, and redacted results. Hold distribution on a failed or unverified required check.

## Unassisted end-user acceptance plan (pending human validation)

Before general rollout (only after user approval — do not send external invites automatically), run an unassisted trial with five non-technical participants using clean browser profiles:

- **Tasks**: connect ChatGPT from the extension, open a page from Claude, check whether existing open tabs are shared, pause/stop access immediately, and verify computer status after sign-in.
- **Target metrics** (recorded without collecting visited URLs, page contents, typed text, or account identifiers):
  - At least 4 of 5 complete first-time setup unassisted (target median under 3 minutes, excluding store download and OAuth sign-in wait).
  - 0 repeated product prompts across 10 new tabs on the same approved site for the same app and profile.
  - 5 of 5 stop/pause access within 10 seconds in both the extension and dashboard.
  - 0 wrong-profile selections and 0 unintended permission escalations.

See [Chrome permission changes](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings), [MV3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Chrome disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements/), [Edge installation](https://support.microsoft.com/en-gb/edge/add-turn-off-or-remove-extensions-in-microsoft-edge) and [Firefox signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/).
