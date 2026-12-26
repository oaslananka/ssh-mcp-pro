# Privacy Policy for SSH MCP Pro

Last updated: December 27, 2026

This notice describes the hosted SSH MCP Pro service at https://ssh-mcp-pro.oaslananka.dev and its locally installed open-source server. This notice does not replace the policies of AI host platforms.

## Data collected by the hosted service

- Accounts: GitHub and Google account identifiers, display names, login names and email addresses where provided through authentication. If you connect a second sign-in, both are stored with one account until you disconnect it or delete the account.
- Devices: Enrolled agent identifiers, aliases, public keys, device profiles, operating-system metadata, connection state and timestamps. SSH private keys remain on the user's device.
- Operations: For each authorized request, the tool name, device, AI connection, timestamps, status and error code, together with security/audit event metadata. These records are kept in the hosted database for usage figures, access control and security auditing. What you ask a tool to do and what it returns, including commands, command output and file contents, passes through the service to your AI app and is not stored in the hosted database.
- Authentication: Hashed dashboard sessions, OAuth client registrations, token hashes and related metadata needed to maintain sessions and revoke access.
- Paid plans: If hosted plans are active, the service sends your account identifier to the maintainer's separate billing service, which runs on Cloudflare. That service keeps a hashed form of the identifier with your plan, its end date, and customer and order references from the payment provider. It receives no devices, requests or results.
- Diagnostics: Limited security events, request counts, failures and latencies may be processed to protect and operate the service.

## Data handling and sharing

SSH private keys, passwords, passphrases and API tokens should not be entered into AI chats. SSH authentication happens on the agent's own device. Tool output, including command and file content you explicitly request, may be returned to the AI platform you connected. Such platforms apply their own data policies. The service uses tenant-based access rules, capability checks and sanitization. The service owner can access limited account and usage information for administration.

## Payments

Payments are handled by Polar Software, Inc., the merchant of record. Polar collects your name, email address, billing address and payment details under its own [privacy policy](https://polar.sh/legal/privacy-policy). Card numbers never reach SSH MCP Pro. The maintainer can see your name, email address, country and purchase history in Polar in order to provide support, refunds and accounting.

## Browser extension data handling

**SSH MCP Pro** offers two independent ways to share content with AI clients. Sharing starts off. Enabling one mode does not authorize the other.

- **Agent tabs (optional).** After you choose Sign in and connect, confirm your account and grant access, the extension connects directly to the hosted service while your browser runs. Authorized AI apps can open tabs on approved sites and receive page text, URLs, titles, element labels and interaction results through the service. These tabs can use existing signed-in accounts. The site list applies to all AI connections authorized for this browser profile. By default each connection can control only the tabs it creates. When you turn on Full access, authorized AI apps can also list and interact with existing tabs. The standard tab list excludes private windows and is limited to permitted HTTPS sites. The extension stores a signing key, pairing details and site choices locally. The service stores the browser public key, label, family, optional computer association, app preferences and access records. The extension reads your account, devices and AI connections on the dashboard to show pairing choices. Existing grants covering future devices may include new profiles. Pause or disconnect in the extension and revoke or remove the profile under Devices.
- **Share an existing tab.** This mode communicates with your local `ssh-mcp-pro-agent` over same-user OS native messaging. Your local agent relays approved tab information to the hosted service and authorized AI client.

- **Data minimization.** The extension does not collect telemetry or analytics and does not read password-manager or autofill stores. Browsing history, cookies, downloads and similar browser data are reachable only after you turn on the optional **Full access** switch in the popup (see below); it is off by default and no AI client can turn it on. Firefox declares browsing activity, website content and website interaction data because approved tab data is transmitted outside the browser.
- **Local sharing only.** Page text, URLs, titles and interactive element labels are accessed only for the single tab you explicitly share from the extension popup, only within that tab's shared origin and any device-level site restrictions, and only while sharing is active. Older extension and agent versions use configured exact-site restrictions and a session timer; expiry ends sharing. In updated versions, explicitly sharing a tab does not require a separate website allowlist; advanced exact-site restrictions are optional, and no manual session duration is required. You can pause or stop at any time. Closing the tab, crossing origins, losing the agent connection or revoking access ends sharing.
- **Full access (optional, off by default).** In the popup you can turn on Full access for this browser profile. Then the AI client you authorized can use the whole browser: open, close and move tabs, read and fill pages, list and change cookies, downloads, history, bookmarks and sessions, capture console messages and the method, URL, status and size of network requests (never headers, cookies or bodies), answer page dialogs, export a tab as PDF, emulate a device, and run JavaScript in a page. This can expose anything you are signed in to, so enable it only on a profile you are willing to give to that AI. Chrome and Edge show their own banner while a tab is being debugged. Only a person using the popup can turn Full access on; no AI client or service setting can. Pause stops it immediately and turning it off ends it. Results are relayed in-flight to the AI client and are not stored on the server; hosted action records keep only the tool name and outcome.
- **Sensitive field protection:** Password, one-time-code, and payment-card fields are excluded from page reads, blocked from typing, and screenshots are disabled pending safe exact-tab capture. Visible page text may nevertheless contain personal or confidential information; share only intended content.
- **No durable page storage:** Browser page text and element snapshots are relayed in-flight to the AI client you authorized and are redacted from hosted action records rather than stored durably on the server.

## Retention and removal

- Signing out deletes the dashboard session. The service removes expired sessions, authorization codes, refresh tokens and one-time device enrollment tokens during cleanup.
- Revoking device access stops new requests. Removing the revoked device also deletes its device record, enrollment tokens and action records from the service database. Separate security audit events survive device removal.
- Request arguments and operation results are not stored. Before December 27, 2026 they were kept for up to 30 days; that stored content has been deleted from the live database.
- The action record (tool name, device, time and status) and security audit events are deleted after 365 days.
- AI app registrations that nobody has signed in with are deleted after about 24 hours.
- Backups on the same server may hold older copies of these records, including content stored before December 27, 2026: up to five recent deployment backups until newer deployments replace them, and encrypted daily backups for about a week.
- Billing and purchase records are kept for as long as tax and accounting law requires, also after the account is deleted. Deleting the account does not cancel a subscription.
- Account records and enrolled devices are kept until you remove them. A signed-in user can permanently delete their own hosted account from the Account page by typing the account name. That deletion removes the account, devices, AI connections, sessions and stored activity. A hashed account reference remains in the service audit trail for up to 365 days. Contact the maintainer through the project's GitHub Issues or private Security Advisories for other retention requests. Keep personal details, credentials and device logs out of public issues.

## Your choices and contact

Connection and device enrollment are voluntary. You may revoke devices and disconnect your MCP connection through the AI client. Only connect systems you own or are authorized to manage. Privacy questions: https://github.com/oaslananka/ssh-mcp-pro/issues . Security reports: https://github.com/oaslananka/ssh-mcp-pro/security/advisories/new .
