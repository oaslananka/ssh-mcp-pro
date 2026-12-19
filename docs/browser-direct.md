# Pair a browser profile

The direct extension lets an AI app open its own tabs on HTTPS sites you approve. It works while the browser is running, even when the computer's SSH agent is offline. Use a dedicated browser profile when you want to keep personal accounts separate. New tabs use the profile's existing site logins.

## Set up once

1. In a release that offers **Agent tabs**, open the extension and choose **Agent tabs → Sign in and connect**. A local agent is optional. The server must support browser pairing. If you only see **Start sharing**, use [local sharing](browser-control.md) until the combined release is available.
2. Confirm the account, browser name and optional computer. This grouping is a user-selected label. It does not attest where the browser runs. An independent profile can be moved under a computer later in **Devices**. Repeat once per browser profile.
3. Select one individual AI connection now or use **Connected AI Apps** later. If the selected connection already has access to the computer, you can also set the default profile for that browser family here. This replaces the previous choice for that connection only. Changing the computer, connection or family clears the checkbox. Check existing grants covering future devices. Shared AI profiles must be edited in Connected AI Apps. The AI client needs both `browser:read` and `browser:control` to open a tab. Renew authorization with the desired scopes if necessary. Read-only inspection cannot start a browser session. A first explicit device selection can require older unbound clients to sign in again.
4. Ask the assistant to open a site. On first use, open the extension marked **?** and select **Agent tabs**. Review the app name, connection suffix and exact hostname. Choose **Always allow** and confirm the browser prompt. The original new-tab request can continue once, for up to 45 seconds or until its earlier deadline. The server rechecks the connection, grants, policy and selected profile. If the request expires or the connection changes, ask for a new tab. Clicks, typing and existing-tab navigation are never retried. You can also allow the current HTTPS site proactively. The profile remembers each site until you remove access. Each authorized AI app uses that same site list.

To open a tab, call `browser_navigate` with the browser device name or ID, `browser: "default"`, `tab_id: 0` and an approved HTTPS URL. Wait for the page to finish loading, then call `browser_read_page` with the returned tab ID. Use fresh references for clicks and typing. You can also activate a tab, use supported navigation keys and scroll. Open another agent tab for a different site. Use the [native extension](browser-control.md) if you need to share a particular existing tab.

## Choosing a profile

A connection with access to both records can address a computer with `browser: "paired:Chrome"`, `"paired:Edge"`, `"paired:Chromium"` or `"paired:Firefox"`. The browser can work while the computer agent is offline. For two profiles of the same family, select a default per AI connection under Devices or address a profile directly. An unavailable selected profile never causes a switch to another browser, the native bridge or desktop input.

Removing or revoking just the computer leaves profiles independent. For a lost computer, use **Revoke computer and browsers** and review the displayed list. A changed membership requires a refresh. Check the result for every profile. Each revocation requires a new enrollment.

## What stays under your control

- By default (Agent tabs mode), the direct extension lists only tabs it created for the requesting AI connection and grant revision; existing user tabs and popups opened by websites are excluded. When the user explicitly enables optional **Full access** in the extension popup, `browser_list_tabs` also lists eligible non-private public HTTPS tabs (still excluding internal browser pages, extension stores, the SSH MCP Pro dashboard, and private/incognito windows). Closing a tab or leaving its site ends control of that tab. The limit is 12 tracked agent tabs per live connection to the server.
- Each action checks the local site permission and server policy. The dashboard can further restrict the site list. A site grant permits access to signed-in content on that site. Page text and actions can be sent through the service to your AI client. Detection of sensitive fields and consequential clicks is a precaution and may miss actions. Complete sign-in, payments and approvals yourself. Screenshots are disabled.
- **Pause access** disconnects immediately. Site permissions remain. **Remove** revokes a site. After a restart, pause or reconnection the assistant must open new tabs. Existing pages stay open for you.
- **Disconnect** deletes the local pairing and forgets the site list. Revoke or remove the device on the dashboard to retire its server record. Pair again if you removed it.
- The extension stores its non-exportable private signing key in its own IndexedDB. It pins the server public key returned during dashboard pairing, verifies the connection and policy challenge, and returns signed results. No enrollment command is copied.

## Release checks

Deploy the matching server before distributing the direct extension. The build targets `https://ssh-mcp-pro.oaslananka.dev`. Build the combined package with `pnpm run build:browser-extension --with-direct`. The direct-only development ZIPs from `pnpm run build:browser-direct` have a different identity and must never replace the store package. See [publication checks](browser-extension-stores.md) and [AI compatibility](browser-app-acceptance.md). Test with a temporary profile and a non-sensitive HTTPS site before release. Verify the browser permission prompt, restart, removal, revocation and a second AI connection. The extension cannot repair a computer's unrelated SSH or desktop service.
