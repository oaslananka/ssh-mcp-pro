# Browser extension store automation

The **Browser Extension Stores** workflow
(`.github/workflows/browser-extension-publish.yml`) is a manual, main-only
check of Chrome Web Store credentials and Firefox Add-ons (AMO) credentials
and package validation. The two stores run independently from a fixed matrix.
There are no dispatch inputs and no submission step while the built package
is a disconnected status-only preview (`pnpm run build:browser-status`).

Browser control is still not released (see [browser control](browser-control.md)).
Once production acceptance, permissions, privacy disclosures, and native host
packaging are complete, the submission workflow can be enabled in a reviewed
change. The publisher CLI has a tested submission path, but do not use it to
submit the preview. Chrome submission defaults to a staged release.

## One-time manual steps

Neither store API creates the first listing in this workflow:

1. **Chrome Web Store:** upload the first package in the Developer Dashboard,
   complete the Store listing and Privacy tabs, and note the 32-character item
   ID. The publisher ID is under Publisher > Settings. Publishing requires
   2-step verification on the Google account.
2. **Firefox Add-ons:** submit the first listed version on AMO with its name,
   summary, categories and license. The add-on ID is the manifest's
   `browser_specific_settings.gecko.id` (`browser-control@ssh-mcp-pro`). New
   add-ons must declare `data_collection_permissions`; the build declares
   `required: ["none"]`.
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
reviewers to the `browser-stores` environment so each run needs approval. Restrict that environment and the Google Workload Identity Federation trust condition to the approved repository and main branch/environment identity. Do not sync runtime secrets.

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
| `AMO_ADDON_ID` | secret, optional | Overrides the manifest add-on ID |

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

Start **Browser Extension Stores** from the Actions tab on main.
The fixed Chrome check reads the item status. The independent Firefox check
signs in and uploads the package to AMO's validator without creating a
version; this does send the package to Mozilla. Neither job submits an
extension for review. Enable a production submission workflow only after
the acceptance criteria are met and a successful check confirms a new version.

Locally, with the same variables exported in the shell:

```bash
pnpm run build:browser-status
node scripts/publish-browser-extension.mjs chrome check
node scripts/publish-browser-extension.mjs firefox check
```

`submit` additionally requires `BROWSER_STORE_SUBMIT=enabled`. The script
prints fixed operation messages, warning status and HTTP status codes only, not provider response bodies. Detailed validation results stay in the provider dashboard. Authenticated requests use the official fixed endpoints, reject redirects and bind polling and submission to the original upload identifier.

Official references (checked 2026-12-14):
[Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api),
[service accounts](https://developer.chrome.com/docs/webstore/service-accounts),
[AMO API authentication](https://mozilla.github.io/addons-server/topics/api/auth.html),
[AMO add-on submission API](https://mozilla.github.io/addons-server/topics/api/addons.html),
[Firefox data collection consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/).
