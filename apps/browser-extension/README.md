# Browser sharing consent panel

This is an unshipped, permissionless local preview for the planned browser extension. The preview has a real Manifest V3 popup and local entrypoint, but no automatic pairing, network transport, browser permission request or page reader. It never authorizes access. It is not a store release.

## Build a local preview

From the repository root:

```sh
pnpm run build
node scripts/build-browser-extension.mjs
```

The build writes only the allowlisted preview assets and a manifest to `artifacts/browser-extension-preview/chromium` and `artifacts/browser-extension-preview/firefox`. Use the browser's supported developer installation flow in a disposable test profile. In Chrome, use Load unpacked; in Firefox, use Load Temporary Add-on. The Firefox preview has a distinct local ID, `browser-sharing-preview@ssh-mcp-pro`. Neither preview registers a native host or requests browser or host permissions.

The popup remains disconnected and clearly identifies itself as a local preview. Its restrictive content security policy permits bundled scripts/styles only, with no network connections. The Firefox manifest declares no data collection. These declarations apply to this preview only and must be reassessed before functional store distribution.

## Local agent status test (separate from consent preview)

`pnpm run build && pnpm run build:browser-status` generates independent
Manifest V3 packages under `artifacts/browser-extension-status` for Chromium
and Firefox. These packages request only `nativeMessaging` and provide a
**Check local agent** button; they never inspect a tab, page, cookie or
browser session. The resulting status is diagnostic and always says browser
access is disabled.

For Linux test installations only, `pnpm browser:status-host chromium --check`
prints the planned per-user native host location without modifying it.
`pnpm browser:status-host chromium --install` (Chromium),
`pnpm browser:status-host chrome-for-testing --install` (Chrome for Testing),
`pnpm browser:status-host chrome --install` (Google Chrome), or
`pnpm browser:status-host firefox --install` (Firefox) registers the exact
development extension identity with the status-only local host. Conflicting registrations
are not replaced. No system-wide paths or actual user browser profiles were
modified during the disposable registration test. On 2026-12-14 the
status-only Firefox package also successfully installed as a temporary
add-on in an isolated Firefox Snap-approved WebDriver profile. The add-on
ID matched `browser-control@ssh-mcp-pro` with only `nativeMessaging`
permission. The native host was not registered in that Firefox test profile;
the installed add-on's background-to-host message exchange and popup
interaction remain unverified. No private Firefox extension URL was navigated.

The **Windows Chromium status test** on 2026-12-14 went further: a
temporary browser profile loaded the real MV3 service worker, the popup
was opened and its check button clicked, and a temporary test-only .NET
native host passed the status handshake to the actual private Node.js
agent named pipe. The popup reported the local agent as reachable
while continuing to show browser access as disabled. The temporary
`HKCU\Software\Chromium\NativeMessagingHosts` entry did not exist
before the test and was removed afterward, as were all temporary
test files and the browser profile. This is **not** an installable
Windows native-host product; persistent registration, signed device
authority, user-approved page access and browser control remain
unimplemented.

The Chromium manifest contains only a public development key for a stable
unpacked ID. It is not a store signing key. Neither this package nor the
earlier permissionless preview is ready for an extension marketplace.

## One-shot local page-read research preview (not AI sharing)

This is a **separate, experimental** Manifest V3 package: it never connects
to the agent, an AI client or the network. The device owner must open the
extension from the toolbar and click **Read the selected tab**. It requests
only `activeTab` and `scripting`, which permit a temporary,
user-invoked read of the selected tab. It has no persistent host grants,
background scripts, nativeMessaging, cookies or storage permissions.

```sh
pnpm run build:browser-local-read
```

Outputs: `artifacts/browser-local-read-preview/chromium` and
`artifacts/browser-local-read-preview/firefox`. This read preview shares
a Chromium development ID with the status-only build, so install **one at a
time** into a disposable test profile. The Firefox read preview uses the
distinct ID `browser-local-read-preview@ssh-mcp-pro`.

The one-shot, isolated-world reader allows HTTPS pages and HTTP loopback
test pages only. It refuses private windows, credential/OTP/payment forms
and prohibited schemes. It returns only up to 12 short rendered heading
or paragraph excerpts from `main`/`article`; sensitive descendants,
hidden or editable text are excluded. The popup independently rechecks the
selected tab before and after reading, displays only validated bounded
text using `textContent` and discards it on close. **URL query strings are checked in memory only to detect tab changes; they are
never displayed, saved or transmitted. Cookies, form values and page HTML are
not collected, and no remote browser commands are possible.**

The real Chromium development extension now passes the repeatable
`pnpm run test:browser-local-read:acceptance` test after
`pnpm run build:browser-local-read`. Configure
`BROWSER_ACCEPTANCE_CHROMIUM` with an absolute Chromium-for-Testing
binary path and optionally `BROWSER_ACCEPTANCE_PLAYWRIGHT` with the
existing Playwright package location. The browser's own
`Extensions.triggerAction` API simulates toolbar invocation, granting
`activeTab` only after the synthetic page finishes loading. Browser
input events then click the actual popup button, and the extension
displays public fixture text without hidden content. With the same
explicit action on a credential-bearing fixture, the extension refuses
the entire page. A normal user-profile or external debugging port is
never involved; the test-only `--enable-unsafe-extension-debugging`
flag is restricted to the disposable sandboxed Chromium process.

The popup permission-denial, stale navigation and sensitive-content
paths also have unit coverage. The test simulates the browser toolbar
action; it does not establish a physical human click, Firefox popup
acceptance, a signed OAuth client connection or remote page sharing.
This local research preview remains separate from the actual
time-limited consent and connection policy required by issue #490.
It is not ready for the extension stores.

## Consent model

The panel uses `BrowserConsentController` and `BrowserReadSession` from the remote source tree. A future trusted extension entrypoint must supply fresh, authenticated local tab and connection snapshots. It must never expose the controller to page scripts or native request arguments.

The user reviews the site origin, connection label, read-only scope and duration before starting. Consent offers expire after one minute; only 5-, 15- and 30-minute sessions are supported. Stop, disconnect, expiry or changes to the selected document or policy invalidate sharing. The UI rejects synthetic click events, but this is only a defense in depth; trusted extension isolation and authenticated connection binding are still required.

## Test status

After `pnpm run build`, run `node scripts/test-browser-native-stdio.mjs` on Windows or Linux to validate native-endian framing across real child-process pipes. The fixture accepts only a synthetic ping and returns a fixed unavailable status; it does not register a native host, connect to the agent, or use browser APIs. Ten scenarios passed on both Windows and Linux on 2026-12-14. This is not a production transport acceptance test.

Synthetic loopback browser tests use disposable profiles and do not read or send real page content. After `pnpm run build`, run `node scripts/test-browser-consent-ui.mjs` on a Linux test host with `google-chrome`, Firefox and `geckodriver` installed. The runner verifies a 320-pixel panel in both engines and uses standard WebDriver interaction on the Firefox synthetic fixture. It does not install an extension.

On 2026-12-14 the Firefox preview installed successfully in a disposable MSI test profile via the supported temporary add-on command. WebDriver refused direct navigation to the private extension page; the installed popup interaction test remains incomplete. Do not bypass that browser restriction. Chrome preview installation is not yet verified. Store submission, authenticated native transport and real page access remain out of scope for this preview.
