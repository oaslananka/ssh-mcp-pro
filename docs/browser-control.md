# Browser control

> **Distribution status:** Consent-based browser sharing, Windows and Linux user-scoped native host installation (`ssh-mcp-pro-agent browser install|status|uninstall`), deterministic Manifest V3 extension builds (`pnpm run build:browser-extension`), and release-coupled store automation are implemented and verified with automated isolated Chrome, Edge, and Firefox acceptance tests. Official Chrome Web Store and Firefox Add-ons (AMO) listings remain subject to one-time store dashboard creation, credential provisioning, and external store review.

Browser control lets an AI connection read and use explicitly shared web pages in a connected computer's own browser (Google Chrome, Chromium, Microsoft Edge, or Mozilla Firefox) through a minimal-permission Manifest V3 extension. Everything travels through the outbound device agent over private local OS IPC (Windows named pipe or Linux private Unix socket), so no inbound port or remote-debugging port is ever opened.

Browser access is **off by default** for every device and every permission profile, including `full-admin`, and is managed independently from desktop screen access.

## Setup

1. Install and register the native messaging host for your browser(s):

   ```sh
   ssh-mcp-pro-agent browser install --browser all
   ssh-mcp-pro-agent browser status
   ```

   To target specific browsers or pin a store extension ID:

   ```sh
   ssh-mcp-pro-agent browser install --browser chrome,edge,firefox --extension-id <id>
   ```

   The explicitly installed Chromium store ID is preserved across reinstall and upgrade, and is read from the private local host registration by both the native host and agent. To change it, select all installed Chromium browsers and restart the agent after changing or removing registrations. Firefox uses its fixed add-on ID. Only use IDs verified in the official store.

   To remove managed registrations cleanly without touching foreign hosts:

   ```sh
   ssh-mcp-pro-agent browser uninstall --browser all
   ```

2. Build the deterministic Manifest V3 extension packages (`chromium` for Chrome/Chromium/Edge and `firefox` for Mozilla Firefox):

   ```sh
   pnpm run build:browser-extension
   ```

3. Start the device agent with browser bridge opt-in enabled:

   ```sh
   SSH_MCP_AGENT_BROWSER=on ssh-mcp-pro-agent run
   ```

4. In the dashboard, open **Manage device** for the computer:
   - Under **Browser access**, choose **Off**, **Read shared tabs**, or **Read and control shared tabs**.
   - Under **Allowed browser sites**, enter exact allowed sites (one per line, no wildcards) and save. The signed policy update pushes to the agent immediately.

5. Ensure the AI connection has been granted the device (see [AI device access](ai-device-access.md)) and explicit OAuth scopes (`browser:read` and, for input, `browser:control`). Default read-only OAuth consent never includes browser scopes automatically.

6. Open the **SSH MCP Pro Browser Sharing** extension popup on the exact tab you want to share, choose **Read pages only** (default) or **Read and control**, select a time limit (5, 15, or 30 minutes), and click **Share this tab**.

Browser control requires agent version 1.25.0 or newer. Older agents keep working; the dashboard disables browser controls for them.

### Allowed sites

Every entry is a site, never a path:

| Entry | Matches |
| --- | --- |
| `example.com` | `http://example.com` and `https://example.com` |
| `https://example.com` | only `https://example.com` |
| `localhost:3000` | `http://localhost:3000` and `https://localhost:3000` |

An empty list allows nothing. Explicit host names only; wildcard access is not supported. A host with no port covers the default HTTP and HTTPS ports; an explicit port stays exact. Pages outside the list are invisible to the AI:
`browser_list_tabs` returns only explicitly shared tabs, and every other tool refuses them.
Browser pages such as settings, extension pages, `file:` URLs and the
extension stores are never available.

### Local off switch

The device owner keeps two local switches that win over the dashboard:

- **Stop sharing** in the extension popup revokes the session and invalidates pending work. Sharing again requires a new explicit local selection.
- The local bridge opens only when the agent starts with
  `SSH_MCP_AGENT_BROWSER=on`. Without it, or with `SSH_MCP_AGENT_BROWSER=off`,
  the bridge stays closed, so the extension cannot connect at all.

## Tools

| Tool | Access | What it does |
| --- | --- | --- |
| `browser_list_tabs` | read | Lists only explicitly shared tabs in an active local session. |
| `browser_screenshot` | read | Temporarily unavailable: exact-tab screenshot capture must be verified before enabling. |
| `browser_read_page` | read | Returns the page text and a numbered list of interactive elements (`ref`). |
| `browser_activate_tab` | control | Brings a tab to the front of its window. |
| `browser_navigate` | control | Navigates an explicitly shared tab to an allowed URL. |
| `browser_click` | control | Clicks an element by a current, locally approved `ref`. |
| `browser_type` | control | Types bounded text into a non-sensitive field by `ref`. |
| `browser_press_keys` | control | Uses a limited navigation key such as Escape, Tab or an arrow; no submit keys or browser shortcuts. |
| `browser_scroll` | control | Scrolls a shared page by a bounded amount. |

Every tool takes `agent_id_or_alias`. Tab actions additionally require explicit `browser` and `tab_id` from a locally approved sharing session. They never fall back to an active tab.

Element references must be scoped to the latest approved top-level document. A navigation or tab closure revokes sharing; outstanding work must be revalidated before a result is returned. The initial read-only authorization primitive permits only tab listing and bounded page reading, not screenshots or input.

### Local user authorization

The extension starts paused. The initial read-only session primitive binds one connection to one explicit tab, exact document and URL, excludes incognito pages, and caps a grant at 30 minutes. It is not itself proof of user consent: only the trusted extension UI may start a session. The device owner explicitly shares a selected tab, with a clear read/control choice and a time-limited session. Browser policy, OAuth scopes, site permissions and the active local session must all allow the operation. Any change of document or origin invalidates element references and requires revalidation. Read the page again to obtain fresh opaque references; references from a previous snapshot are not reusable. Click inspection is read-only, and execution rechecks the target and approval deadline. Navigation and clicks that may cause external changes require a separate, local, action-specific approval bound to the exact pending operation. A model-supplied boolean (including `allow_submit`) is not authorization. The extension must reject sensitive fields, stale requests and denied/expired approvals; no arbitrary code execution or browser shortcuts. Screenshots must be suppressed whenever sensitive content cannot be excluded. Pausing, closing the tab or disconnecting ends sharing immediately.

### What the AI cannot do

- Read or fill password, one-time-code or payment card fields. The page reader
  leaves their values out, and typing into them is refused.
- Use the browser's saved passwords, autofill data, cookies, history or
  downloads. The extension does not request those permissions.
- Reach a site outside the allowed list, including through a navigation.
- Run its own JavaScript in a page.

## How it works

```text
AI client ──MCP──▶ control plane ──signed WebSocket──▶ device agent
                                                         │  local bridge (named pipe or
                                                         │  Unix socket, per-user token)
                                                         ▼
                                           native messaging host (stdio)
                                                         │  started by the browser for
                                                         │  this extension only
                                                         ▼
                                                 browser extension
                                                         │  Chromium: narrow read-only adapter (planned)
                                                         │  Firefox: tabs + scripting
                                                         ▼
                                                    browser tabs
```

1. **Agent bridge (status transport implemented, browser actions disabled).** Only
   after a verified signed `agent.ready` proof, an explicitly enabled
   `browser.read` policy with nonempty canonical origins, and the owner's
   `SSH_MCP_AGENT_BROWSER=on` local opt-in, the agent creates an ephemeral
   private named pipe (Windows) or Unix socket (Linux/macOS). A random per-run
   token is stored in the protected agent directory as `browser-bridge.json`
   and never logged. It authenticates allowlisted native-host callers and
   accepts only bounded status/pause messages. Policy updates, disconnect and
   shutdown revoke the local channel. Private storage failures fail closed.
   The absent environment flag and `SSH_MCP_AGENT_BROWSER=off` disable it.
2. **Native messaging host (status-only executable and Linux development registration).**
   The dedicated `ssh-mcp-pro-browser-host` executable reads framed native
   messages, validates Chrome's extension origin or Firefox's manifest path
   and add-on ID, then connects using the private token. The separate
   `browser:status-host` development command can register it *only* in the
   invoking Linux user's browser configuration, with exact allowlists and
   without replacing a conflicting registration. See
   [local connection test](#local-connection-test-not-browser-control).
   It never reads pages. Windows registration and the intended production
   `ssh-mcp-pro-agent browser install` command are still not implemented.
   The permissionless consent preview does not pair with it.
3. **Extension.** A Manifest V3 extension opens a native port only for a locally approved sharing session. In
   both engines, the first implementation is limited to explicit tab selection and read-only operations, with narrow user-granted access. No debugger permission, arbitrary script execution or input automation is enabled.
4. **Policy enforcement.** The control plane checks the OAuth scope, the
   device grant and the device policy. The agent checks the signed policy
   again. The initial read request accepts only a version, request ID, operation and exact arguments. Connection identity and verified policy must come from a separately authenticated transport context, not request fields or MCP arguments. The draft signed action envelope requires a server-assigned OAuth connection identity for browser actions and rejects connection identity supplied through action arguments. The draft control-plane preflight now requires a verified OAuth connection with an active device grant, read scope and capability, an online device with the matching owner and current policy version, and a nonempty canonical site allowlist. It rejects screenshots and input, and all browser execution remains disabled even when preflight succeeds. The server records a persistent device-grant revision for each OAuth connection. Every successful replacement of the device selection (even an unchanged selection) advances that revision atomically, so restoring a removed grant cannot revive an earlier authority snapshot. A new browser sharing session must require fresh local consent. The local consent and read-session primitives now bind approval to the connection ID, grant revision, policy version and a trusted transport-lifetime identifier. A changed generation invalidates pending offers and read tickets; restoring the old snapshot does not restore consent. The future authenticated adapter must provide and enforce these values, including a new transport identifier on reconnect. The local native-host transport exists for status only. OAuth connection binding, live revocation of browser sessions, installed browser adapters and signed remote dispatch still need implementation; no browser operations are enabled. Restart, disconnect, rollback or loss of authority must end sharing rather than preserve grants across server versions. The extension revalidates the selected document and local grant immediately before returning a result.

### Browser differences

| | Chrome, Edge, Chromium, Brave | Firefox |
| --- | --- | --- |
| Screenshot and input | Disabled pending separate privacy/approval acceptance | Disabled pending separate privacy/approval acceptance |
| Visible indicator | Planned toolbar sharing indicator | Planned toolbar sharing indicator |
| Compatibility | Must pass actual Chromium extension tests | Must pass actual Firefox extension tests |

### Agent requirements

The native host runs as the signed-in user, so the agent must run as the same
user: `ssh-mcp-pro-agent run`, or the standard installer, which starts the
agent at sign-in in the user's session. An agent running as a system service
under another account cannot be reached by the user's browser and reports
that no browser is connected.

## Local connection test (not browser control)

A **separate development-only build** can check whether the signed-in device
agent's private native host is reachable. It has only the `nativeMessaging`
permission: no host or tab permissions, content scripts, debugger access,
browser automation or page capture. Clicking **Check local agent** sends a
fixed, content-free status request and always displays that browser actions
remain unavailable. The consent-only preview remains permissionless and
does not connect.

```sh
pnpm run build
pnpm run build:browser-status
```

The deterministic local packages are written to
`artifacts/browser-extension-status/chromium` and
`artifacts/browser-extension-status/firefox`. The Chromium development ID is
pinned with a **public-only** manifest key; the private signing key is not
stored in the repository. This ID is not the eventual Chrome Web Store ID.
The Firefox development ID is `browser-control@ssh-mcp-pro`.

A **Linux-only, per-user development registration** is also provided:

```sh
pnpm browser:status-host chromium --check
pnpm browser:status-host chromium --install
# Alternatives for different development browsers:
pnpm browser:status-host chrome-for-testing --install
pnpm browser:status-host chrome --install
pnpm browser:status-host firefox --install
```

These targets use separate, browser-defined configuration directories:
`~/.config/chromium/NativeMessagingHosts`,
`~/.config/google-chrome-for-testing/NativeMessagingHosts`,
`~/.config/google-chrome/NativeMessagingHosts`, and
`~/.mozilla/native-messaging-hosts`, respectively.

The `--check` command makes no changes; `--install` writes only an
owner-controlled launcher and an exact-ID host manifest under the invoking
user's browser configuration. The installer refuses existing conflicting
files, symlinks and system-wide registration. The Linux helper also checks
the complete directory ancestry before creating registration files, and
requires the resolved Node executable and local build entry points to be
owned by the invoking user or root and not writable by other accounts.
Use a trusted user-owned or administrator-managed Node installation and
build location; do not weaken filesystem permissions to make the check pass.
A disposable Linux home
directory passed both Chrome and Firefox registration tests, including
repeat installation, private file modes and conflict rejection. The status
add-on was also installed successfully in a separate disposable Firefox
Snap-approved profile with exact add-on ID and `nativeMessaging` permission.
Firefox acceptance so far is **extension installation only**, not a
proven native messaging handshake. Some sandboxed Firefox distributions
may require their own supported native messaging portal. Do not bypass
browser restrictions.

**Windows Chromium status-only acceptance (2026-12-14):** An isolated
Chromium for Testing instance with a disposable profile loaded the
development MV3 extension and its real service worker. The popup opened,
and clicking **Check local agent** exercised the entire chain:
extension → registered temporary native host executable → Node.js host →
owner-only local agent named pipe → extension. The popup reported
`Local agent reachable. Browser access is not enabled.`, and the
status-only test exited successfully. The test used a disposable .NET host
launcher and a new, exact-ID `HKCU\Software\Chromium\NativeMessagingHosts`
registration only for the duration of the test; before registration it
verified that the key did not exist, and after completion it verified
that the key and temporary browser profile, local agent metadata and
launcher were removed. No public debugging port, production browser
profile, web page data or browser automation privileges were used.
This validates the **transport** only; it does **not** constitute a
shipped Windows native-host installer or enable any browser read/control
operation. Formal repeatable installed-browser release acceptance is
still required.

The device agent creates the local bridge only after a verified signed ready
proof **and** an enabled canonical site-scoped browser policy **and** local
`SSH_MCP_AGENT_BROWSER=on`. These requirements are intentionally not
satisfied by default. Even when connected, the native host reports
`available: false`, rejects page requests and grants no OAuth authority.
This is a connectivity diagnostic, not a way to activate browser access.

## Local-only page-read research (not remote sharing)

A separate `pnpm run build:browser-local-read` script produces minimal
developer-only Chromium and Firefox MV3 packages. They request only
`activeTab` and `scripting`: the user must invoke the toolbar extension
and click a second local-read button. There is no native Messaging host,
background worker, network connection, page storage, host-wide grant or
AI/agent transport. The preview shows only a bounded rendered-text summary
in its popup, uses `textContent` rather than HTML rendering, and discards
the output on close. Its code rejects credential/OTP/payment forms,
incognito, unsafe origins, hidden/editable regions, sensitive descendants
and navigation during a read. All other URLs and failed permissions are
refused. This is **not** an authorization to share content with an AI
connection: the signed OAuth grant, locally approved site and tab, active
document identity, cancellation, revocation and remote result sanitation
still need integration.

The real **Chromium development add-on** now passes a browser-owned
temporary `activeTab` acceptance test, not just a stand-alone DOM
fixture: the browser's CDP `Extensions.triggerAction` simulates the
toolbar action on a fully loaded synthetic local tab, creates the actual
MV3 popup, and CDP `Input.dispatchMouseEvent` performs a trusted click
on its real **Read the selected tab** button. The popup displays the
approved public text and excludes hidden text. A second, separately
granted credential-bearing tab is refused. See the repeatable test below.

```powershell
# Use only a disposable Playwright test browser, never a real-user Chrome profile.
$env:BROWSER_ACCEPTANCE_CHROMIUM = "C:\path\to\chromium-for-testing\chrome.exe"
$env:BROWSER_ACCEPTANCE_PLAYWRIGHT = "C:\path\to\playwright\package"
pnpm run build:browser-local-read
pnpm run test:browser-local-read:acceptance
```

The opt-in test harness uses Chromium's
`--enable-unsafe-extension-debugging` **only in the temporary test
browser** because the CDP extension-action API requires it. Playwright
uses a private debugging pipe, keeps Chromium's sandbox enabled, and
creates no public debugging port or real-user browser profile.
The environment variables select the test executable and an existing
Playwright installation; no new runtime dependency is required.

The positive test is a **browser-simulated toolbar interaction**, not
an observed physical mouse click or a completed remote-AI connection.
Firefox's true installed-popup positive `activeTab` interaction is still
unverified. This experimental build is separate from the status-only
Native Messaging add-on, has no AI transmission, and must not be
published or installed alongside that add-on (the Chromium development
IDs coincide).

## Install the local preview

The separate consent preview remains permissionless and disconnected. Build it from the repository root:

```sh
pnpm run build
node scripts/build-browser-extension.mjs
```

The preview output is in `artifacts/browser-extension-preview/chromium` and `artifacts/browser-extension-preview/firefox`. See the [preview README](../apps/browser-extension/README.md) for the supported temporary installation procedure and verified test status. The preview cannot pair with the agent, read browser pages, or grant access.

The production registration, browser install/status/uninstall CLI and signed store packages described in the design are planned only, not supported commands in this build. The draft OAuth browser scopes are not advertised or issued until the feature is ready.

## Privacy and audit

- Screenshots and page content are returned to the AI client only. They are
  not written to the action history; the stored record keeps the tool, device,
  time and outcome.
- Browser action arguments and result bodies (including errors, page URLs and text) are omitted from durable action records; only non-content execution metadata is retained. Agent console previews are disabled for browser operations, including when verbose output is explicitly enabled.
- Read tools are annotated as read-only; click, type and key presses as
  destructive, so AI clients ask for confirmation according to their own
  approval settings.

## Store publication acceptance (planned)

- Use a single-purpose Manifest V3 extension with bundled, reviewable logic, narrow permissions and optional site access; do not request broad browser data permissions or load remote executable code.
- Show the user exactly what tab is shared, who can access it, the permission level and remaining session duration. Offer immediate stop and revoke controls. Provide a truthful privacy policy and data-use disclosures, including transfer to the authorized AI client, retention, revocation and deletion.
- Test on real Chromium and Firefox with synthetic pages, including denial, navigation, expiry, pause, reconnect, sensitive fields and stale references. Reviewer instructions must demonstrate the feature with a safe demo, not personal accounts or credentials.
- First item upload and Store listing/Privacy configuration use the Chrome Web Store Developer Dashboard. Subsequent updates can use the v2 API with a publisher-linked service account and short-lived credentials. Keep service account keys out of source, extension packages, logs and chat; prefer keyless authentication where supported. Stage releases and verify review status before public rollout.
- The manual **Browser Extension Stores** workflow checks credentials and submits staged versions after the first listing exists. See [browser extension store automation](browser-extension-stores.md).

Official references (checked 2026-12-14): [Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api/), [service accounts](https://developer.chrome.com/docs/webstore/service-accounts), [program policies](https://developer.chrome.com/docs/webstore/program-policies/policies), [Manifest V3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging), [Firefox permissions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/permissions).
