# Install from a release download

Every [GitHub release](https://github.com/oaslananka/ssh-mcp-pro/releases/latest) carries ready-to-use ZIP packages. Each one is built by the release workflow from the tagged source, listed in `ssh-mcp-pro-bundles-<version>.sha256`, and has a build provenance attestation. The archives are deterministic: the same source gives the same bytes.

| File | For | What to do with it |
| --- | --- | --- |
| `ssh-mcp-pro-chrome-extension-<version>.zip` | Chrome, Edge, Brave, other Chromium browsers | Extract, then load it unpacked (below). Keeps a fixed extension ID. |
| `ssh-mcp-pro-firefox-extension-<version>.zip` | Firefox | Load it temporarily, or use Developer Edition, Nightly or ESR (below). |
| `ssh-mcp-pro-claude-plugin-<version>.zip` | Claude (claude.ai, Cowork, Claude Desktop) | Upload it as a plugin. |
| `ssh-mcp-pro-antigravity-plugin-<version>.zip` | Antigravity | Extract, then `agy plugin install <folder>`. |
| `ssh-mcp-pro-chatgpt-plugin-<version>.zip` | Publishing to the OpenAI platform portal | Upload it in the portal. Most people connect with the hosted URL instead. |
| `ssh-mcp-pro-chrome-web-store-<version>.zip` | Publishing to the Chrome Web Store | Upload it in the Chrome Web Store dashboard. |

## Verify a download

```powershell
# the checksum file lists every ZIP of the release
sha256sum -c ssh-mcp-pro-bundles-<version>.sha256 --ignore-missing
gh attestation verify ssh-mcp-pro-chrome-extension-<version>.zip --repo oaslananka/ssh-mcp-pro
```

## Chrome, Edge, Brave

1. Extract the ZIP into a folder you will keep (the browser reads it from there).
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked** and select the extracted folder.

Chrome shows a developer-mode notice for unpacked extensions and does not update them. Install the next release the same way, or use the Chrome Web Store listing when it is available. The unpacked build pins the extension ID so the local agent's native messaging allow-list keeps working.

## Firefox

Firefox Release and Beta only run extensions that Mozilla has signed, so an unsigned ZIP cannot be installed permanently there.

- **Temporary (any Firefox):** open `about:debugging`, choose **This Firefox**, then **Load Temporary Add-on** and select the ZIP. It stays until Firefox restarts.
- **Permanent (Developer Edition, Nightly, ESR):** set `xpinstall.signatures.required` to `false` in `about:config`, then use **Install Add-on From File**.
- **Signed (Release):** install the signed listing from addons.mozilla.org once Mozilla has approved it.

## Claude

1. Open [Customize → Plugins](https://claude.ai/customize/plugins/yours).
2. Choose **Add → Upload plugin** and select `ssh-mcp-pro-claude-plugin-<version>.zip`.
3. Open the plugin and connect **ssh-mcp-pro** under **Connectors**, then sign in.

For a directory submission, point the portal at the `apps/claude/plugin` folder of this repository. The same files are in the ZIP.

## Antigravity

```powershell
Expand-Archive ssh-mcp-pro-antigravity-plugin-<version>.zip -DestinationPath ssh-mcp-pro-plugin
agy plugin install .\ssh-mcp-pro-plugin
```

`agy plugin install https://github.com/oaslananka/ssh-mcp-pro` also works and installs from the repository.

## ChatGPT

Connect directly with **Add custom MCP server** and `https://ssh-mcp-pro.oaslananka.dev/mcp`. To publish or update the plugin, open the [OpenAI platform portal](https://platform.openai.com/plugins), choose **Upload new or existing plugin**, pick your verified developer identity and upload `ssh-mcp-pro-chatgpt-plugin-<version>.zip`. The ZIP holds `plugin.json`, `mcp.json` and `assets/` at its root. Reviewer credentials, the demo recording URL and the MCP domain verification are entered in the portal, never in the ZIP.

## Chrome Web Store

Upload `ssh-mcp-pro-chrome-web-store-<version>.zip` in the [developer dashboard](https://chrome.google.com/webstore/devconsole). It is the same extension without the development `key`, because the store assigns its own ID. The release workflow can also publish it for you.

## How the packages are checked

`pnpm run validate:chatgpt-app`, `validate:claude-connector` and `validate:antigravity-plugin` check the sources against each vendor's documented contract. The Antigravity check runs the official `agy plugin validate --strict`, and `claude plugin validate --strict` passes for the Claude plugin. `node scripts/build-release-bundles.mjs` then packages everything and re-reads every archive to confirm its layout, version and extension ID rules before the release workflow attests it.
