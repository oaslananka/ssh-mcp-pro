# Browser extension store automation

The **Browser Extension Stores** workflow (`.github/workflows/browser-extension-publish.yml`) builds deterministic Manifest V3 extension packages (`pnpm run build:browser-extension --with-direct`), uploads versioned ZIP archives and `SHA256SUMS.txt` artifacts, and runs guarded store lifecycle actions for Chrome Web Store (API v2) and Firefox Add-ons / AMO (API v5).

- **Fully automatic after a release:** once the Release workflow has published npm, it dispatches this workflow with the exact release tag. The package job builds both stores' ZIPs; each store job compares the extension inputs with the source tag for the release that store actually serves. Unchanged packages are skipped and an outstanding review is left alone. When Firefox did not receive an earlier GitHub release, the next eligible tag still compares against the version Firefox actually serves. Store approval remains separate from a successful upload.
- **One switch:** the repository/environment variable `BROWSER_STORE_PUBLISH` is `auto` when unset (check, then submit), `check` (validate credentials and packages only) or `off` (skip store jobs). The former `BROWSER_STORE_AUTOMATION_ENABLED`, `BROWSER_STORE_AUTO_SUBMIT` and per-store `BROWSER_DIRECT_*_SUBMIT` variables are no longer read and can be deleted.
- **Manual run:** dispatch the workflow on a stable release tag. Set the repository variable `BROWSER_STORE_FORCE=true` to skip the approved-source comparison; it does not replace an active review, bypass Firefox evidence, or retry unchanged rejected Chrome source. Dispatching on `main` only builds preview packages and never touches the stores.
- **Arbitrary commits and pull requests** never trigger store submission.
- **Microsoft Edge:** Edge natively installs extensions from the Chrome Web Store using the same deterministic Chromium MV3 package (`artifacts/browser-extension/chromium`). Dedicated Microsoft Partner Center API automation is optional and only needed if an independent Edge Add-ons listing is created later.

## Combined store release

The workflow builds the combined package twice from the same verified source. It keeps the native host, the Chrome store item and the Firefox ID `browser-control@ssh-mcp-pro`. Check the existing item ID, published version and store status first. Use a higher version. The combined package targets Chrome 137+ and Firefox 153+. Test an upgrade from the listed version in a disposable profile for permission warnings before submitting.

1. Deploy the matching service and verify both setup paths, privacy disclosures, authenticated pairing and revocation. Review the Chrome listing and privacy questionnaire for direct transfer before submission. The previous local-only disclosure is insufficient.
2. Run `pnpm run verify:local` (add `-- --stores` to also check the Doppler `ci` store credentials). It builds both packages, loads the extension into real Chrome and Edge, runs every plugin contract and the browser acceptance suite.
3. Release as usual. The pipeline submits to both stores automatically. Set `BROWSER_STORE_PUBLISH=check` to rehearse without submitting.
4. Chrome publishes automatically after approval (`DEFAULT_PUBLISH`); set the optional `CWS_PUBLISH_TYPE=STAGED_PUBLISH` variable if you prefer to press Publish yourself. Firefox stays "Awaiting Review" until Mozilla's reviewers approve the version; that wait cannot be automated or skipped.

The combined package adds storage for pairing and remembered sites, alarms for reconnection, access to the hosted dashboard for the user-started pairing dialog and optional HTTPS site permissions requested individually. Chromium also uses the side panel. Logic is bundled. Do not accept remote scripts or arbitrary action programs.

## Security and release controls

- **Version consistency:** `EXPECTED_EXTENSION_VERSION` enforces that `manifest.json` matches `package.json` before any store API call.
- **Duplicate-version guard:** Firefox scans all AMO version channels with a bounded pagination limit. Only an active listed version with approved or awaiting-review status may be skipped; disabled, rejected, unlisted, incomplete and conflicting versions fail closed. Chrome submission inspects `fetchStatus()` revision versions and skips re-uploading an already published or submitted version.
- **Bounded retries:** transient `429`/`502`/`503`/`504` store responses retry up to 3 times with backoff.
- **Secret-free logs:** API response bodies are never printed; only fixed status messages and HTTP codes are logged.
- **Rollback strategy:** browser stores do not roll back version numbers in place; publish a patched higher semver release (or unpublish/halt staged rollout in the store dashboard).

## Reviewer demo and permission justification

Install-time permissions carry no browser warning beyond access to the hosted dashboard:

- `activeTab`: lets the user explicitly share the currently focused tab from the popup.
- `scripting`: injects isolated-world read/interaction helpers on demand only into tabs the user shared or the AI opened on an approved site.
- `storage`, `alarms`: keep the browser pairing, remembered site choices and reconnection timer locally.
- `sidePanel` (Chromium only): shows the activity monitor; it grants no site access.
- `debugger` (Chromium only): attaches the Chrome DevTools protocol to a tab, only while the person has turned on **Full access** in the popup and has not paused it. It powers console and network capture (method, URL, status and size only; no headers, cookies or bodies), dialog handling, PDF export, device emulation and page evaluation, and the generic `browser_cdp` tool. Chrome shows its own "is debugging this browser" banner while attached; the extension detaches when the work ends.

Two permissions are **optional** and requested at runtime, only when the user presses **Enable local sharing** to share an existing tab through the local agent:

- `nativeMessaging`: connects to the local `io.github.oaslananka.ssh_mcp_pro` native host over same-user OS IPC.
- `tabs`: reads the shared tab's title/URL to enforce exact origin checks and stop sharing on navigation or close.

Optional permissions are requested at runtime and never at install time: `nativeMessaging` and `tabs` for local sharing, and, when the person turns on **Full access**, optional HTTP and HTTPS host access. The Chromium package requests no further browser-data permissions: the Chrome Web Store rejects permissions that the code never calls (violation "Purple Potassium", December 2026), so cookies, history, bookmarks and similar APIs are not declared, and page data is reached through the debugger instead. The Firefox package additionally requests the WebExtension APIs the paired AI may use (`cookies`, `history`, `bookmarks`, `sessions`, `webNavigation`, `search`, `topSites`, `browsingData`, `idle`, `management`, `find`). Without Full access, Agent tabs use only the sites the person approves one by one. The extension never requests `<all_urls>` or `webRequest` and does not store page contents in the background. Full access is off by default, can only be turned on by the person in the popup (no AI client can do it), can be paused instantly and applies only to the paired browser profile. Hosted action records keep only the tool name and outcome; browser arguments and results (page contents, cookie values, evaluated values) are never stored.

Reviewer verification steps:

1. Run `pnpm run build:browser-extension` and inspect `artifacts/browser-extension/chromium/manifest.json` and `artifacts/browser-extension/firefox/manifest.json`.
2. Run `node scripts/test-browser-e2e-acceptance.mjs` to execute the isolated loopback synthetic-page acceptance suite (sensitive password/OTP masking, consequential submit confirmation, stale element ref rejection, cross-origin stop, and native host IPC revocation).
3. Load the unpacked package in a test profile, open the popup on a test page, verify **Not sharing** is the initial state, see the **New here? Setup guide** link, click **Enable local sharing** (grants the two optional permissions) then **Start sharing**, verify the toolbar badge (`CTRL`, or `READ` with optional Read only), and click **Stop sharing** to confirm immediate termination.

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

## Firefox listing and reviewer evidence

The protected Firefox submit job creates a deterministic compressed source archive from the exact verified release Git commit, without local untracked files. It records the release version, exact source URL and SHA-256 hashes of the Firefox ZIP and source archive in reviewer notes. The archive is attached only to the matching listed version and its presence is re-read; existing reviewer source is never replaced. If a prior upload is partially complete, rerun the same release rather than submitting another version.

The version-neutral English summary, description, homepage and developer comments in the checked-in metadata are reconciled against the latest listed version after source attachment. Other translations, categories and manual previews are preserved. A new version requires an earlier approved listed version; older tags cannot overwrite the latest listing. Privacy wording describes both legacy timed sessions and current explicitly shared tabs.

The Firefox preview is a real browser capture, not generated artwork. The PNG and capture evidence live in `apps/browser-extension/store-previews/`; the capture metadata binds the image to the exact release package and source. The package fingerprint normalizes only the manifest version. Any other extension change requires a new capture from the real built Firefox package before submission; do not change the fingerprint just to bypass this gate. Run `pnpm run capture:firefox-preview` (it installs the built package into a disposable headless Firefox and screenshots the real popup) and commit the result; `pnpm run check:firefox-preview`, which `verify:local` runs, and the unit tests fail early when the stored capture is stale. Once AMO approves the version, rerun its verified release tag with submission enabled to synchronize the matching preview and caption. The workflow never deletes other previews or publishes the new UI as current while review is pending. A partially uploaded unlabeled image requires inspection before retry. Review approval is external and no recurring polling job is installed.

For a local Firefox submission, build the package, use a clean checkout of the exact approved release tag, set `EXPECTED_SOURCE_SHA` to that commit, then run:

```bash
git archive --format=tar --output=artifacts/browser-extension/ssh-mcp-pro-browser-source.tar "$EXPECTED_SOURCE_SHA"
test "$(git get-tar-commit-id < artifacts/browser-extension/ssh-mcp-pro-browser-source.tar)" = "$EXPECTED_SOURCE_SHA"
gzip -n artifacts/browser-extension/ssh-mcp-pro-browser-source.tar
```

## Credentials

Store API credentials live in Doppler project `ssh-mcp-pro`, **root config
`ci`**, not `prd` or any derived branch config. The
`browser-stores` GitHub environment stores exactly one bootstrap secret:
`DOPPLER_TOKEN`, a **read-only service token restricted to
`ssh-mcp-pro/ci`**. The workflow installs the pinned Doppler CLI and
injects only this config into the actual Chrome/Firefox publication commands
(`doppler run --no-fallback`). This avoids copying store API keys
into GitHub or giving release jobs runtime database/OAuth/signing secrets.
Rotate the scoped service token in Doppler and update the GitHub environment
secret if compromised. Limit the environment to the verified `main`
and `ssh-mcp-pro-v*` refs and restrict Google Workload Identity
Federation to the repository and environment identity.

The workflow additionally checks the public
`https://ssh-mcp-pro.oaslananka.dev/browser-setup` guide before submitting; it
will not advertise an unserved installation page. The existing release
workflow dispatches the immutable-tag store jobs after verified npm
publication. No extra server or recurring timer is required.

| Name | Kind | Source |
| --- | --- | --- |
| `DOPPLER_TOKEN` | GitHub **environment secret only** | Read-only token for Doppler `ssh-mcp-pro/ci` |
| `CWS_PUBLISHER_ID` | Doppler `ci` | Chrome Developer Dashboard > Publisher > Settings |
| `CWS_ITEM_ID` | Doppler `ci` | 32-character extension ID shown in item's Package tab |
| `CWS_SERVICE_ACCOUNT_KEY` | Doppler `ci`, only if keyless sign-in is impossible | Service account JSON, prefer keyless |
| `CWS_WIF_PROVIDER` | GitHub environment variable | Keyless Workload Identity Federation provider |
| `CWS_SERVICE_ACCOUNT` | GitHub environment variable | Service account email added to Chrome publisher |
| `CWS_PUBLISH_TYPE` | GitHub environment variable, optional | `DEFAULT_PUBLISH` (default, publishes after approval) or `STAGED_PUBLISH` |
| `BROWSER_STORE_PUBLISH` | GitHub variable, optional | `auto` (default), `check` or `off` |
| `AMO_JWT_ISSUER` | Doppler `ci` | AMO API key (JWT issuer) |
| `AMO_JWT_SECRET` | Doppler `ci` | AMO API secret |
| `AMO_ADDON_ID` | Doppler `ci`, optional | Existing add-on slug or ID, matching the manifest GUID |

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

Run `pnpm run verify:local -- --stores` locally to validate credentials through
Doppler before a release, or dispatch **Browser Extension Stores** on a release
tag with `BROWSER_STORE_PUBLISH=check`. The Firefox check uploads to AMO's
validator but does not create a version. A main dispatch builds preview
packages only; do not dispatch older tags that predate this contract.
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

### Applying downloaded updates

A paired Chromium extension may keep a background worker alive with heartbeats.
On browsers with runtime context inspection, a store update notification schedules
a reload on a connection alarm after at least one quiet minute. Active requests,
native sharing, pairing, pending site approval, agent-owned tabs, open extension
views and unsent socket data postpone the reload. The browser remains responsible
for downloading and validating the package. No new permission is required.
Already installed builds without this handler still depend on the browser's usual
idle period or restart for the first update.
