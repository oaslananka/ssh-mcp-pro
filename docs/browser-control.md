# Browser control

For automatic new tabs on approved sites, see [pair a browser profile](browser-direct.md). The combined store build includes an optional direct connection and the original local sharing mode. This page documents local sharing.

> **Distribution status:** Consent-based browser sharing, user-scoped Windows/Linux native host installation, deterministic Manifest V3 packages, and release-coupled store automation are implemented. Automated evidence covers isolated Chrome and Edge DOM operations, installed production Chromium read-only and control sharing on Windows, and installed production Firefox native messaging with sharing off on Windows. Physical local consent, real authorized-client acceptance, and Firefox browser operations remain to be verified. Confirm the published item ID and version in each store before rollout.

Local browser sharing lets an AI connection read and use explicitly shared web pages in a connected computer's own browser (Google Chrome, Chromium, Microsoft Edge, or Mozilla Firefox) through a minimal-permission Manifest V3 extension. Everything travels through the outbound device agent over private local OS IPC (Windows named pipe or Linux private Unix socket), so no inbound port or remote-debugging port is ever opened.

Browser access is **off by default** for every device and every permission profile, including `full-admin`, and is managed independently from desktop screen access.

## Setup

Store users can start at the public [browser setup guide](https://ssh-mcp-pro.oaslananka.dev/browser-setup). The extension popup links there for a short explanation of device enrollment, AI-client MCP configuration and sharing. This setup route is public and does not require a signed-in dashboard session.

1. Install and register the native messaging host for your browser(s):

   ```sh
   ssh-mcp-pro-agent browser install --browser all
   ssh-mcp-pro-agent browser status
   ```

   On an enrolled device, `browser install` also records an owner-local,
   enrollment-bound browser bridge opt-in (`browser-bridge-opt-in.json`) so
   the device agent opens its private local bridge automatically when browser
   access is enabled in the signed dashboard policy. You can toggle this local
   switch at any time with `ssh-mcp-pro-agent browser enable` or
   `ssh-mcp-pro-agent browser disable`, or override it for any run with
   `SSH_MCP_AGENT_BROWSER=off`.

   On Windows, the installer creates missing user-owned product and host
   directories with a private owner/SYSTEM/Administrators DACL. If an existing
   directory has foreign access or an unsafe path, installation refuses without
   changing its permissions or replacing another native host. Resolve the
   existing directory with the device owner before retrying; do not grant
   broader permissions or disable the private-path checks.

   To target specific browsers or pin a store extension ID:

   ```sh
   ssh-mcp-pro-agent browser install --browser chrome,edge,firefox --extension-id <id>
   ```

   `all` targets Chrome, Edge, Chromium, and Firefox. For Chrome for Testing, explicitly select `--browser chrome-for-testing` (a separate registration on Linux and the Chrome registry alias on Windows). Include it in a comma-separated selection when changing identities or removing all registrations that you installed. Removing another browser must preserve its shared host files.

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
   - For agents version 1.25.2 or newer, **Any site I explicitly share** is the default after enabling browser access. No website list to maintain. For extra restrictions, choose **Restrict to specific sites (advanced)** and list exact sites. Older agents must be updated before using the simpler shared-tab setting.

5. Ensure the AI connection has been granted the device (see [AI device access](ai-device-access.md)) and explicit OAuth scopes (`browser:read` and, for input, `browser:control`). Default read-only OAuth consent never includes browser scopes automatically.

6. Open the **SSH MCP Pro** extension popup on the exact tab you want to share, click **Start sharing**. Select **Read only** first if you do not want control. Sharing continues until paused, stopped, or invalidated; no session duration needs to be selected.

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
- The local bridge opens only when the device owner opts in locally — either
  through `ssh-mcp-pro-agent browser install` / `ssh-mcp-pro-agent browser enable`
  (stored as a private enrollment-bound preference) or with
  `SSH_MCP_AGENT_BROWSER=on`. Setting `SSH_MCP_AGENT_BROWSER=off` or running
  `ssh-mcp-pro-agent browser disable` always keeps the bridge closed.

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

Element references are scoped to the latest approved top-level document and snapshot. Same-origin navigation invalidates references; cross-origin navigation and tab closure stop sharing. Outstanding work is revalidated before a result is returned. Read-only sharing permits tab listing and bounded page reading, not input; screenshot capture is disabled for every mode.

### Local user authorization

The production extension starts with sharing off. Only its trusted popup can start sharing an explicit tab. The owner starts sharing with read and control, or selects read-only access. Device policy, OAuth scopes, the locally shared site setting (optionally an exact-site restriction), and the active local session must all permit an operation. Sharing has no fixed time limit. Pause blocks access and invalidates element references; Resume restores the same session. Stop, tab closure, cross-origin navigation, disconnect or revocation ends the grant. Any change of document invalidates element references; read the page again to obtain fresh references. Consequential clicks and cross-origin navigation still require action-specific local approval, with a bounded approval deadline. A model-supplied boolean (including allow_submit) cannot authorize these actions. Sensitive fields, stale requests and denied or expired action approvals are rejected. No arbitrary JavaScript or browser shortcuts are permitted; screenshots remain disabled.

### What the AI cannot do

- Read or fill password, one-time-code or payment card fields. The page reader
  leaves their values out, and typing into them is refused.
- Use the browser's saved passwords, autofill data, cookies, history or
  downloads. The extension does not request those permissions.
- Reach a site outside the allowed list, including through a navigation.
- Run its own JavaScript in a page.

These limits describe the default. The paired browser profile can switch on
**Full access** in the extension popup, which a person must do on that browser;
no AI client can turn it on. While it is on, and not paused, the tools below
work on any eligible public HTTPS tab for every authorized AI app, with no per-site or per-app
prompt, and the limits above no longer apply. Only an app's explicit exclusions, private windows,
local networks and the SSH MCP Pro dashboard itself stay out. An open tab can
be moved to any other eligible site; without Full access a tab stays on its own site. Pause (and Resume, in Settings or the
toolbar popup) blocks and restores them
immediately and the popup lists the latest actions (names and hosts only,
never page content or arguments).

## Full access tools

All need the `browser.control` scope and the Full access switch. The paired
browser shows its own "is debugging this browser" banner while the debugger is
attached. Chromium only, except `browser_api`, which works wherever the
requested WebExtension API exists. The tab and window tools run one fixed
`browser_api` call each, so installed extensions need no update.

| Tool | What it does |
| --- | --- |
| `browser_api` | Calls a WebExtension API method and returns its JSON result. Chromium exposes tabs, windows and scripting; Firefox also exposes cookies, history, bookmarks, sessions and more. Events and the `management` calls that remove or disable extensions are refused. |
| `browser_close_tab` | Closes a tab. |
| `browser_cdp` | Sends any Chrome DevTools Protocol command to a tab, except commands that would end the whole browser. |
| `browser_evaluate` | Runs a JavaScript expression in a page and returns its JSON value. A thrown error comes back as data. |
| `browser_capture` | Starts, reads and stops a recording of console messages, page errors, finished or failed network requests (method, URL, status, type and size; never headers, cookies or bodies) and JavaScript dialogs. Reads page through a cursor, keeps the newest 300 entries and reports how many were dropped. |
| `browser_dialog` | Accepts or dismisses the alert, confirm, prompt or beforeunload dialog that blocks a tab. Start `browser_capture` with `dialogs` first: Chrome only reports dialogs that open while the debugger is watching. |
| `browser_pdf` | Prints a tab to a PDF and returns it as base64, up to about 500 KB (use `page_ranges` or `scale` for long pages). |
| `browser_reload_tab`, `browser_go_back`, `browser_go_forward` | Reload a tab or move through its history. |
| `browser_duplicate_tab`, `browser_move_tab`, `browser_pin_tab`, `browser_mute_tab`, `browser_set_zoom` | Copy, reorder, pin, mute or zoom one tab. |
| `browser_list_windows`, `browser_focus_window`, `browser_set_window_state` | List non-private windows, bring one to the front, or restore, minimize, maximize or full-screen it. |
| `browser_emulate` | Emulates a viewport, device scale, mobile mode, user agent, location, color scheme, offline mode or network speed until `reset` is sent. Chrome does not let extensions change the timezone or locale. |

`browser_capture` and `browser_emulate` keep the debugger attached between
calls; everything else detaches when the call ends. A background tab only
re-lays out after it is shown, so restoring its viewport becomes visible then.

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
                                                         │  Chromium and Firefox: tabs + scripting
                                                         ▼
                                                    browser tabs
```

1. **Agent bridge.** After verified signed agent readiness, a site-scoped browser policy and local `SSH_MCP_AGENT_BROWSER=on` opt-in, the agent opens a private named pipe or Unix socket. The per-run authentication token is stored in the protected agent directory, never logged. Policy updates, disconnect and shutdown revoke the channel; unsafe storage fails closed.
2. **Native messaging host.** The browser starts `ssh-mcp-pro-browser-host`, which validates the exact extension identity, exchanges bounded native messages and connects to the private agent channel. The production `browser install`, `status` and `uninstall` commands manage user-scoped registrations on Windows and Linux. Conflicting or unsafe files are not overwritten. The separate development status registration below is only a diagnostic.
3. **Extension.** The MV3 popup requires local sharing of an explicit tab. The approved access mode and live sharing state determine which bounded operations can run. The extension installs with only `activeTab` and `scripting` for this mode; `tabs` and `nativeMessaging` are optional permissions requested when you press **Enable local sharing**. In this mode it does not run arbitrary caller-supplied JavaScript, use the debugger or request broad host permissions; those capabilities exist only behind the opt-in Full access switch (see [Full access tools](#full-access-tools)). Consequential clicks and approved cross-origin navigation require separate local approval; the latter ends sharing. Screenshots remain disabled.
4. **Policy enforcement.** The control plane validates the OAuth connection, required scope, device grant and policy before dispatch, and rechecks live authority before returning results. The agent verifies the signed action and device policy; the extension revalidates the tab, origin, document and active local session. A changed device-grant revision cannot revive an earlier authority snapshot. Browser restart, disconnect, policy change or loss of local approval must not preserve stale access.

### Browser differences

| | Chrome, Edge, Chromium | Firefox |
| --- | --- | --- |
| Production package | Chromium MV3 ZIP | Firefox MV3 ZIP (Firefox 140+) |
| Screenshot | Disabled | Disabled |
| Automated evidence | Isolated Chrome/Edge DOM operations; installed Chromium read-only/control and lifecycle checks | Installed native messaging and default denial on Windows; sharing operations unverified |
| Store distribution | Initial listing and review pending | Initial listing and review pending |

### Agent requirements

The native host runs as the signed-in user, so the agent must run as the same
user: `ssh-mcp-pro-agent run`, or the standard installer, which starts the
agent at sign-in in the user's session. An agent running as a system service
under another account cannot be reached by the user's browser and reports
that no browser is connected.

### Installed production-extension test evidence (2026-12-15)

In disposable Windows browser profiles, the production installer, extension and
private native messaging bridge were exercised with synthetic test data:

- Chromium for Testing 153: a browser-simulated toolbar interaction shared an
  exact test tab in read-only mode. Reading, hidden-text exclusion,
  wrong-tab rejection, disabled screenshots, denial of control in read-only
  mode, pause, resume and stop passed. Control-mode type and click, sensitive
  field exclusion, rejection of stale references and model-supplied approval,
  local denial of a consequential action, and revocation also passed. A denied
  first request did not bind the session; cross-origin navigation and native
  disconnect terminated sharing, and reconnect required a fresh local grant.
  In the historical timed-session build, with the popup closed and no new browser requests, the real five-minute
  grant expired after 300 seconds, notified the agent, cleared the badge
  and denied subsequent read/list requests.
  A subsequent installed-extension check delivered an allowed ArrowDown DOM
  keyboard event to a synthetic page and denied Enter and post-revocation
  key requests. These are page events, not OS-level keyboard shortcuts.
  Initial test timing failures required
  waiting for the test document and visible controls before interaction.
- Firefox 162 with geckodriver 0.37.1: the production XPI installed temporarily
  with its declared add-on ID. The actual extension connected through the
  production native host to the private bridge, reported a paused session and
  denied access before sharing. No page was shared or read.

Temporary native host registrations and browser profiles were removed.
The tests used no personal profile, store-signed extension, real remote
AI connection or physical user approval. Firefox consent and page operations,
remaining browser-specific scenarios and full real-client acceptance are still open.

A separate loopback integration test uses the real MCP SDK, OAuth code
exchange, signed agent readiness/policy/action envelopes, agent executor
and browser dispatcher with a synthetic browser socket. It verifies the
actual read and control output schemas, scope denial, in-flight device-grant
revocation and redacted action/audit records. This is not acceptance of a
live third-party AI client or physical local consent.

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
That historical Firefox **status-preview** test verified installation only.
The separate production Windows test below verifies native messaging.
Some sandboxed Firefox distributions may require their own supported native
messaging portal. Do not bypass browser restrictions.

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
This historical diagnostic validates the **transport** only. It does not validate the separate production installer or production browser read/control flow. Full installed-browser release acceptance is still required.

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

The preview above is not the production extension. For the production package, user-scoped installer and explicit OAuth browser scopes, follow [Setup](#setup). Store-signed public packages remain unavailable until the external listing and review process is complete.

## Privacy and audit

- Screenshots and page content are returned to the AI client only. They are
  not written to the action history; the stored record keeps the tool, device,
  time and outcome.
- Browser action arguments and result bodies (including errors, page URLs and text) are omitted from durable action records; only non-content execution metadata is retained. Agent console previews are disabled for browser operations, including when verbose output is explicitly enabled.
- Read tools are annotated as read-only; click, type and key presses as
  destructive, so AI clients ask for confirmation according to their own
  approval settings.

## Store publication acceptance (remaining external gates)

- Use a single-purpose Manifest V3 extension with bundled, reviewable logic, narrow permissions and optional site access; do not request broad browser data permissions or load remote executable code.
- Show the user exactly what tab is shared, who can access it, the permission level and remaining session duration. Offer immediate stop and revoke controls. Provide a truthful privacy policy and data-use disclosures, including transfer to the authorized AI client, retention, revocation and deletion.
- Test on real Chromium and Firefox with synthetic pages, including denial, navigation, expiry, pause, reconnect, sensitive fields and stale references. Reviewer instructions must demonstrate the feature with a safe demo, not personal accounts or credentials.
- First item upload and Store listing/Privacy configuration use the Chrome Web Store Developer Dashboard. Subsequent updates can use the v2 API with a publisher-linked service account and short-lived credentials. Keep service account keys out of source, extension packages, logs and chat; prefer keyless authentication where supported. Stage releases and verify review status before public rollout.
- The manual **Browser Extension Stores** workflow checks credentials and submits staged versions after the first listing exists. See [browser extension store automation](browser-extension-stores.md).

Official references (checked 2026-12-14): [Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api/), [service accounts](https://developer.chrome.com/docs/webstore/service-accounts), [program policies](https://developer.chrome.com/docs/webstore/program-policies/policies), [Manifest V3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging), [Firefox permissions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/permissions).
