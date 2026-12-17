# Browser extension store automation

The **Browser Extension Stores** workflow (`.github/workflows/browser-extension-publish.yml`) builds deterministic Manifest V3 extension packages (`pnpm run build:browser-extension --with-direct`), uploads versioned ZIP archives and `SHA256SUMS.txt` artifacts, and runs guarded store lifecycle actions for Chrome Web Store (API v2) and Firefox Add-ons / AMO (API v5).

- **Manual dispatch:** builds packages without store credentials by default. Dispatch on a published stable release tag to build that exact version. There are no workflow inputs.
- **Release lifecycle:** after verified npm publication, the Release workflow dispatches this workflow with the exact release tag. The event commit must match the published tag and version and be an ancestor of main. Store jobs are optional: enable repository variable BROWSER_STORE_AUTOMATION_ENABLED only after credential provisioning and acceptance. Submission additionally requires BROWSER_STORE_AUTO_SUBMIT=enabled in the protected browser-stores environment. For credential checks keep BROWSER_STORE_AUTO_SUBMIT=disabled; main dispatches never access the stores.
- **Arbitrary commits and pull requests** never trigger store submission.
- **Microsoft Edge:** Edge natively installs extensions from the Chrome Web Store using the same deterministic Chromium MV3 package (`artifacts/browser-extension/chromium`). Dedicated Microsoft Partner Center API automation is optional and only needed if an independent Edge Add-ons listing is created later.

## Combined store release

The workflow builds the combined package twice from the same verified source. It keeps the native host, the Chrome store item and the Firefox ID `browser-control@ssh-mcp-pro`. Check the existing item ID, published version and store status first. Use a higher version. The combined package targets Chrome 137+ and Firefox 153+. Test an upgrade from the listed version in a disposable profile for permission warnings before submitting.

1. Deploy the matching service and verify both setup paths, privacy disclosures, authenticated pairing and revocation. Review the Chrome listing and privacy questionnaire for direct transfer before submission. The previous local-only disclosure is insufficient.
2. Use protected check mode first. Keep `BROWSER_STORE_AUTO_SUBMIT` disabled. A successful package job alone does not mean a store received a submission.
3. For each approved store set its own environment switch to `enabled` (`BROWSER_DIRECT_CHROME_SUBMIT` or `BROWSER_DIRECT_FIREFOX_SUBMIT`) in addition to both existing automation and submission switches. Anything else runs that store in check mode. Check mode can still send an archive to Mozilla for validation.
4. Chrome defaults to `STAGED_PUBLISH`. Confirm approval, explicitly publish the staged update and verify the publicly installed version. Test the [AI connection matrix](browser-app-acceptance.md). Keep the Firefox switch off until runtime validation and listing review are complete.

The combined package adds storage for pairing and remembered sites, alarms for reconnection, access to the hosted dashboard for the user-started pairing dialog and optional HTTPS site permissions requested individually. Chromium also uses the side panel. Logic is bundled. Do not accept remote scripts or arbitrary action programs.

## Security and release controls

- **Version consistency:** `EXPECTED_EXTENSION_VERSION` enforces that `manifest.json` matches `package.json` before any store API call.
- **Duplicate-version guard:** Firefox scans all AMO version channels with a bounded pagination limit. Only an active listed version with approved or awaiting-review status may be skipped; disabled, rejected, unlisted, incomplete and conflicting versions fail closed. Chrome submission inspects `fetchStatus()` revision versions and skips re-uploading an already published or submitted version.
- **Bounded retries:** transient `429`/`502`/`503`/`504` store responses retry up to 3 times with backoff.
- **Secret-free logs:** API response bodies are never printed; only fixed status messages and HTTP codes are logged.
- **Rollback strategy:** browser stores do not roll back version numbers in place; publish a patched higher semver release (or unpublish/halt staged rollout in the store dashboard).

## Reviewer demo and permission justification

The native sharing path relies on four core permissions:

- `activeTab`: lets the user explicitly share the currently focused tab from the popup.
- `scripting`: injects isolated-world read/interaction helpers on demand only into the user-shared tab.
- `tabs`: reads tab title/URL to enforce exact origin checks and stops sharing immediately on navigation or close.
- `nativeMessaging`: connects to the local `io.github.oaslananka.ssh_mcp_pro` native host over same-user OS IPC.

It never requests `<all_urls>`, `cookies`, `history`, `webRequest`, `debugger`, or background storage of page contents.

Reviewer verification steps:

1. Run `pnpm run build:browser-extension` and inspect `artifacts/browser-extension/chromium/manifest.json` and `artifacts/browser-extension/firefox/manifest.json`.
2. Run `node scripts/test-browser-e2e-acceptance.mjs` to execute the isolated loopback synthetic-page acceptance suite (sensitive password/OTP masking, consequential submit confirmation, stale element ref rejection, cross-origin stop, and native host IPC revocation).
3. Load the unpacked package in a test profile, open the popup on a test page, verify **Not sharing** is the initial state, see the **New here? Setup guide** link, click **Start sharing**, verify the toolbar badge (`CTRL`, or `READ` with optional Read only), and click **Stop sharing** to confirm immediate termination.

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

The Firefox preview is a real browser capture, not generated artwork. The PNG and capture evidence live in `apps/browser-extension/store-previews/`; the capture metadata binds the image to the exact release package and source. The package fingerprint normalizes only the manifest version. Any other extension change requires a new capture from the real built Firefox package before submission; do not change the fingerprint just to bypass this gate. Once AMO approves the version, rerun its verified release tag with submission enabled to synchronize the matching preview and caption. The workflow never deletes other previews or publishes the new UI as current while review is pending. A partially uploaded unlabeled image requires inspection before retry. Review approval is external and no recurring polling job is installed.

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

Keep repository flag `BROWSER_STORE_AUTOMATION_ENABLED` and environment
flag `BROWSER_STORE_AUTO_SUBMIT` disabled until the first Chrome
listing is manually published, Firefox review is complete, credentials are
verified and the public
`https://ssh-mcp-pro.oaslananka.dev/browser-setup` guide returns 200.
The workflow additionally checks this public guide in submit mode; it will
not advertise an unserved installation page. Once enabled, the existing
release workflow automatically dispatches immutable-tag store jobs after
verified npm publication. No extra server or recurring timer is required.

| Name | Kind | Source |
| --- | --- | --- |
| `DOPPLER_TOKEN` | GitHub **environment secret only** | Read-only token for Doppler `ssh-mcp-pro/ci` |
| `CWS_PUBLISHER_ID` | Doppler `ci` | Chrome Developer Dashboard > Publisher > Settings |
| `CWS_ITEM_ID` | Doppler `ci` | 32-character extension ID shown in item's Package tab |
| `CWS_SERVICE_ACCOUNT_KEY` | Doppler `ci`, only if keyless sign-in is impossible | Service account JSON, prefer keyless |
| `CWS_WIF_PROVIDER` | GitHub environment variable | Keyless Workload Identity Federation provider |
| `CWS_SERVICE_ACCOUNT` | GitHub environment variable | Service account email added to Chrome publisher |
| `CWS_PUBLISH_TYPE` | GitHub environment variable, optional | `STAGED_PUBLISH` (default) or `DEFAULT_PUBLISH` |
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

Once the initial Chrome listing is manually published and provider
credentials exist, verify them in **check mode**: set repository
`BROWSER_STORE_AUTOMATION_ENABLED=enabled`, keep environment
`BROWSER_STORE_AUTO_SUBMIT=disabled` and manually dispatch
**Browser Extension Stores** at the latest eligible stable release tag.
The Firefox check uploads to AMO's validator but does not create a version.
After both credential checks succeed and the hosted guide is live, enable
`BROWSER_STORE_AUTO_SUBMIT=enabled`. Future eligible release tags submit only for stores with their individual switches enabled. A main dispatch builds preview packages only; do not
dispatch older tags that predate this contract.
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
