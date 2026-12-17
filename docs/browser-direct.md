# Pair a browser profile

The direct extension lets an AI app open its own tabs on HTTPS sites you approve. It works while the browser is running, even when the computer's SSH agent is offline. Use a dedicated browser profile when you want to keep personal accounts separate. New tabs use the profile's existing site logins.

## Set up once

1. Use a server with the browser pairing endpoint. Build the preview from the repository with `pnpm run build:browser-direct`. The two unsigned ZIPs go to `artifacts/browser-direct/`. Extract the Chromium ZIP and use **Load unpacked** in the extensions page. The Firefox build is experimental and needs a compatible Firefox with document targeting and a signed package for regular installation.
2. Open **SSH MCP Pro · Browser**, select **Sign in and connect**, sign in to the dashboard and confirm the account and browser name. The extension registers a separate device. The computer's scheduled task and native messaging host are not involved.
3. Choose **Manage AI access** and select this browser in **Connected AI Apps**. The AI client needs both `browser:read` and `browser:control` to open a tab. Check existing grants that cover all devices. If needed, reconnect the client with browser access and refresh its tool list. A read-only inspection connector cannot start a browser session.
4. Ask the assistant to open a site. On first use, open the extension marked **?**, review the exact hostname, choose **Always allow**, confirm the browser prompt and retry the request. You can also allow the current HTTPS site proactively. The profile remembers each site until you remove access. Each authorized AI app uses that same site list.

To open a tab, call `browser_navigate` with the browser device name or ID, `browser: "default"`, `tab_id: 0` and an approved HTTPS URL. Wait for the page to finish loading, then call `browser_read_page` with the returned tab ID. Use fresh references for clicks and typing. You can also activate a tab, use supported navigation keys and scroll. Open another agent tab for a different site. Use the [native extension](browser-control.md) if you need to share a particular existing tab.

## What stays under your control

- The direct extension lists only tabs it created for the requesting AI connection and grant revision. Existing tabs and popups opened by websites are excluded. Closing a tab or leaving its site ends control of that tab. The limit is 12 tracked tabs per live connection to the server.
- Each action checks the local site permission and server policy. The dashboard can further restrict the site list. A site grant permits access to signed-in content on that site. Page text and actions can be sent through the service to your AI client. Detection of sensitive fields and consequential clicks is a precaution and may miss actions. Complete sign-in, payments and approvals yourself. Screenshots are disabled.
- **Pause access** disconnects immediately. Site permissions remain. **Remove** revokes a site. After a restart, pause or reconnection the assistant must open new tabs. Existing pages stay open for you.
- **Disconnect** deletes the local pairing and forgets the site list. Revoke or remove the device on the dashboard to retire its server record. Pair again if you removed it.
- The extension stores its non-exportable private signing key in its own IndexedDB. It pins the server public key returned during dashboard pairing, verifies the connection and policy challenge, and returns signed results. No enrollment command is copied.

## Release checks

Deploy the matching server before distributing the direct extension. The build targets `https://ssh-mcp-pro.oaslananka.dev`. The existing native store packages and publishing workflow are separate. Test with a temporary profile and a non-sensitive HTTPS site before release. Verify the browser permission prompt, restart, removal, revocation and a second AI connection. The extension cannot repair a computer's unrelated SSH or desktop service.
