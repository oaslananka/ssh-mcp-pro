# Browser access in AI apps

Reviewed against platform documentation on 17 December 2026. This is a release checklist. Store approval and live end-to-end acceptance are separate from local package validation.

Use the hosted Streamable HTTP endpoint `https://ssh-mcp-pro.oaslananka.dev/mcp` with user authorization. Keep public inspection and reviewer sessions read-only. For a personal connection verify the client actually requests browser scopes. Confirm that discovery exposes browser tools only after authorization. Never embed a fixed user credential in an app package.

| Platform | Connection and review |
| --- | --- |
| ChatGPT | Test a custom MCP connection with a real eligible account. Verify the deployment domain, publishing identity and OAuth flow separately for the [remote MCP review](https://developers.openai.com/plugins/deploy/app-review) and [plugin submission](https://developers.openai.com/plugins/deploy/submission). Recheck the tool snapshot after any change. |
| Claude | In [Customize → Connectors](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities), add a custom Web connector and complete authorization. Use the [directory portal](https://claude.com/changelog/claude-directory-submission-portal) separately for public distribution. |
| Gemini | [Custom apps](https://support.google.com/gemini/answer/17209137) require eligible personal US accounts, age 18+, English and Gemini History enabled. Add the server in Connected Apps on the web. Verify [OAuth with PKCE](https://developers.google.com/connected-apps/mcp/oauth) and tool discovery. CLI results do not establish web acceptance. |

## Required release evidence

- Install the signed previous release in an isolated profile. Upgrade to the combined package. Confirm that no cloud connection starts until pairing and that local tab sharing still works. Repeat with the native helper absent.
- Use two accounts with the same computer name. Confirm independent browser profiles, two same-family profiles, per-connection defaults, computer-only removal, grouped revocation and full cancellation after site permission removal.
- Test with two AI clients against a synthetic HTTPS page. A client can open, read and interact with its own permitted tab. A second client cannot read that tab. Check a cross-site redirect, paused mode, a browser restart, a network interruption, stale page references and revocation. Do not use real credentials, personal pages or purchases for these checks.
- Verify that the screen and system actions stay disabled on the browser profile. Validate the optional Windows startup task after sign-in with the packaged release and the separate Ops desktop app running.
- Record browser and extension versions, server revision, platform account eligibility and redacted results. Hold distribution on a failed or unverified required check.

See [Chrome permission changes](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings), [MV3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Chrome disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements/), [Edge installation](https://support.microsoft.com/en-gb/edge/add-turn-off-or-remove-extensions-in-microsoft-edge) and [Firefox signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/).
