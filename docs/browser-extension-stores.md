# Browser extension store automation

The **Browser Extension Stores** workflow (`.github/workflows/browser-extension-publish.yml`) builds deterministic Manifest V3 extension packages (`pnpm run build:browser-extension`), uploads versioned ZIP archives and `SHA256SUMS.txt` artifacts, and runs guarded store lifecycle actions for Chrome Web Store (API v2) and Firefox Add-ons / AMO (API v5).

- **Manual dispatch:** builds packages without store credentials by default. Dispatch on a published stable release tag to build that exact version. There are no workflow inputs.
- **Release lifecycle:** after verified npm publication, the Release workflow dispatches this workflow with the exact release tag. The event commit must match the published tag and version and be an ancestor of main. Store jobs are optional: enable repository variable BROWSER_STORE_AUTOMATION_ENABLED only after credential provisioning and acceptance. Submission additionally requires BROWSER_STORE_AUTO_SUBMIT=enabled in the protected browser-stores environment. For credential checks keep BROWSER_STORE_AUTO_SUBMIT=disabled; main dispatches never access the stores.
- **Arbitrary commits and pull requests** never trigger store submission.
- **Microsoft Edge:** Edge natively installs extensions from the Chrome Web Store using the same deterministic Chromium MV3 package (`artifacts/browser-extension/chromium`). Dedicated Microsoft Partner Center API automation is optional and only needed if an independent Edge Add-ons listing is created later.

## Security and release controls

- **Version consistency:** `EXPECTED_EXTENSION_VERSION` enforces that `manifest.json` matches `package.json` before any store API call.
- **Duplicate-version guard:** Firefox scans all AMO version channels with a bounded pagination limit. Only an active listed version with approved or awaiting-review status may be skipped; disabled, rejected, unlisted, incomplete and conflicting versions fail closed. Chrome submission inspects `fetchStatus()` revision versions and skips re-uploading an already published or submitted version.
- **Bounded retries:** transient `429`/`502`/`503`/`504` store responses retry up to 3 times with backoff.
- **Secret-free logs:** API response bodies are never printed; only fixed status messages and HTTP codes are logged.
- **Rollback strategy:** browser stores do not roll back version numbers in place; publish a patched higher semver release (or unpublish/halt staged rollout in the store dashboard).

## Reviewer demo and permission justification

The production extension declares only four minimal MV3 permissions:

- `activeTab`: lets the user explicitly share the currently focused tab from the popup.
- `scripting`: injects isolated-world read/interaction helpers on demand only into the user-shared tab.
- `tabs`: reads tab title/URL to enforce exact origin checks and stops sharing immediately on navigation or close.
- `nativeMessaging`: connects to the local `io.github.oaslananka.ssh_mcp_pro` native host over same-user OS IPC.

It never requests `<all_urls>`, `cookies`, `history`, `webRequest`, `debugger`, or background storage of page contents.

Reviewer verification steps:

1. Run `pnpm run build:browser-extension` and inspect `artifacts/browser-extension/chromium/manifest.json` and `artifacts/browser-extension/firefox/manifest.json`.
2. Run `node scripts/test-browser-e2e-acceptance.mjs` to execute the isolated loopback synthetic-page acceptance suite (sensitive password/OTP masking, consequential submit confirmation, stale element ref rejection, cross-origin stop, and native host IPC revocation).
3. Load the unpacked package in a test profile, open the popup on a test page, verify **Not sharing** is the initial state, click **Share this tab**, verify the toolbar badge (`READ`/`CTRL`), and click **Stop sharing** to confirm immediate termination.

## One-time manual steps

Chrome requires a manual first listing. AMO supports first-listing creation through its API, guarded by the same protected submission switch:

1. **Chrome Web Store:** upload the first package in the Developer Dashboard,
   complete the Store listing and Privacy tabs, and note the 32-character item
   ID. The publisher ID is under Publisher > Settings. Publishing requires
   2-step verification on the Google account.
2. **Firefox Add-ons:** review the checked-in public listing metadata in
   apps/browser-extension/store-metadata.json, including the reviewer notes,
   license and categories. An authorized submit run can create the first listed
   add-on using AMO API v5 and attach the canonical privacy policy. For later
   versions, the existing listing GUID must match the manifest. The raw privacy
   policy is synchronized before submission; a failed update on the first
   listing must be resolved before the run is considered successful. A retry
   checks the existing version and never blindly recreates it. The add-on ID is the manifest's
   `browser_specific_settings.gecko.id` (`browser-control@ssh-mcp-pro`). New
   add-ons must declare `data_collection_permissions`; the build declares
   browsing activity, website content and website activity. Firefox 140+ is required for built-in consent.
3. **Native host origin:** the Chrome Web Store assigns a new extension ID; the
   development `key` is removed from store packages. Add the store ID to the
   native host's allowed origins before releasing a version that uses native
   messaging.

## Credentials

Keep the values in Doppler (project `ssh-mcp-pro`) in a separate environment
such as `ci` with its own root config, and sync only that config to the
GitHub environment `browser-stores` with Doppler's GitHub integration. Do not
use the runtime `prd` config or a branch config of it: branch configs inherit
the root's runtime secrets, and the hosted server never needs store
credentials. Add required
reviewers to the `browser-stores` environment so each run needs approval. Restrict that environment and the Google Workload Identity Federation trust condition to the approved repository, protected release tags and environment identity. Do not sync runtime secrets.

| Name | Kind | Source |
| --- | --- | --- |
| `CWS_PUBLISHER_ID` | secret | Chrome Developer Dashboard > Publisher > Settings |
| `CWS_ITEM_ID` | secret | Item ID shown on the item's Package tab |
| `CWS_SERVICE_ACCOUNT_KEY` | secret, only without keyless sign-in | JSON key of the publisher's service account |
| `CWS_WIF_PROVIDER` | variable, keyless sign-in | Workload Identity Federation provider resource name |
| `CWS_SERVICE_ACCOUNT` | variable, keyless sign-in | Service account email added in the dashboard |
| `CWS_PUBLISH_TYPE` | CLI variable, future submission only | `STAGED_PUBLISH` (default) or `DEFAULT_PUBLISH` |
| `AMO_JWT_ISSUER` | secret | AMO API key (JWT issuer) |
| `AMO_JWT_SECRET` | secret | AMO API secret |
| `AMO_ADDON_ID` | secret, optional | Optional existing listing slug or ID; must resolve to the manifest GUID |

Chrome service account setup: enable the Chrome Web Store API in a Google
Cloud project, create a service account without extra roles, and add its email
under Account in the Developer Dashboard (one service account per publisher).
Prefer keyless sign-in: let the repository's GitHub OIDC identity impersonate
that service account through Workload Identity Federation
(`roles/iam.workloadIdentityUser` on the service account) and leave
`CWS_SERVICE_ACCOUNT_KEY` unset. The workflow then requests a 10-minute token
with the `https://www.googleapis.com/auth/chromewebstore` scope. Use a JSON key
only if keyless sign-in is not possible, and rotate it.

AMO credentials come from the API credentials page of the developer account
(`https://addons.mozilla.org/developers/addon/api/key/`). Each request signs
a new HS256 token that expires after one minute.

## Running

Start **Browser Extension Stores** from the Actions tab on main. To validate store credentials, enable BROWSER_STORE_AUTOMATION_ENABLED, keep BROWSER_STORE_AUTO_SUBMIT=disabled, and dispatch the workflow on the corrected stable release tag. A main dispatch builds preview packages only. Do not dispatch historic tags that predate this contract.
The fixed Chrome check reads the item status. The independent Firefox check
signs in and uploads the package to AMO's validator without creating a
version; this does send the package to Mozilla. Neither job submits an
extension for review. Enable a production submission workflow only after
the acceptance criteria are met and a successful check confirms a new version.

Locally, with the same variables exported in the shell:

```bash
pnpm run build:browser-extension
node scripts/publish-browser-extension.mjs chrome check
node scripts/publish-browser-extension.mjs firefox check
```

`submit` additionally requires `BROWSER_STORE_SUBMIT=enabled`. The script
prints fixed operation messages, warning status and HTTP status codes only, not provider response bodies. Detailed validation results stay in the provider dashboard. Authenticated requests use the official fixed endpoints, reject redirects and bind polling and submission to the original upload identifier.

Official references (AMO version and privacy endpoints rechecked 2026-12-15):
[Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api),
[service accounts](https://developer.chrome.com/docs/webstore/service-accounts),
[AMO API authentication](https://mozilla.github.io/addons-server/topics/api/auth.html),
[AMO add-on submission API](https://mozilla.github.io/addons-server/topics/api/addons.html),
[Firefox data collection consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/).
