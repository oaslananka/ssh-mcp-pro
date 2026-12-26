# Manage which AI connections can access your devices

A successful OAuth token exchange creates an independent AI connection, or renews an explicitly selected existing connection. An owner can decide which
enrolled devices that connection can see and use through the SSH MCP Pro cloud
control plane, without disabling the device for other AI connections.

## Choices when you connect an AI app

The authorization page asks two questions before you sign in:

- **Access level:** **View only** is the default, limited to requested host,
  device, status, log and file read permissions. **Full access** grants every
  permission the app requested, only when explicitly selected. If the app requests
  only elevated permissions, the user must explicitly approve them or leave without
  connecting. No unrequested permissions are added.
- **More options** holds the choices most people do not need. While it stays
  closed, the app gets the devices in your account now and not ones you add later.
  - **Browser access** appears when both browser scopes and broader permissions were
    requested. It grants browser read and control, plus device discovery only if
    requested.
  - **Devices:** **All my current devices** (default) shares the devices in your
    account at authorization. **Choose specific devices after sign-in** signs you in
    first, then shows your enrolled devices (with each device's permission profile,
    desktop and browser ceilings) so you can pick individual machines or join an
    existing shared AI profile. **Current and future devices** explicitly includes
    later enrollments. **Choose devices later** shares none until you select them
    under **Connected AI Apps**. Existing all-devices grants are unchanged.
  - The exact permissions the app asked for are listed at the end.

The page heading names the app by the address sign-in returns to, not by the name
the app gives itself.

Each device's permission profile still limits what any AI can do on it: full
access cannot exceed a device set to **Read-only**. Browser control is optional
and works with [agent tabs](browser-direct.md) or explicit local sharing through a compatible device agent. See [Browser control](browser-control.md) for setup and availability.
Desktop control stays a per-device opt-in under **Devices**.

Open **AI apps** in the menu and choose **Connect an AI app** for connection
instructions. The **Connected AI Apps** page groups
recognized providers by their registered HTTPS callback addresses, not merely
their display names. Grouping is for management and does not merge OAuth identities.

During authorization, when a compatible existing connection is available, you can
explicitly renew it or create a new independent connection. A successful token
exchange activates the replacement with the existing device access and retires
the old credentials. Failed or abandoned authorization leaves the old connection
working. The service cannot infer that two registrations belong to the same
external AI account.

Expand a provider group to manage individual connections or save a common device
list. A group update starts with the intersection of existing permissions and
requires confirmation before changing them. Existing custom shared profiles are
preserved and remain separately manageable. Every connection retains independent
credentials, scopes and disconnection controls.

## Configure device access

1. Sign in to the web workspace and open **Connected AI Apps**.
2. Under the authorized connection, select **All my devices** or the enrolled
   devices it may access. Online and offline devices can both be selected. A
   newly added device is shared automatically only with connections set to
   **All my devices**.
3. Select **Save device access**. Once saved, new tool requests use these
   permissions immediately. The **Devices** page displays an inverse summary
   of which AI connections have explicit access.
4. To stop only one AI connection, select **Disconnect this AI**. The device
   remains enrolled and usable by other authorized connections.
   **Revoke device** and **Remove device** under **Devices** are global actions,
   and should not be used merely to disconnect one AI.

An authorization made with **Choose devices later**, or from an older
authorization page without the device choice, starts with no shared devices.
An AI connected without a selected device receives an empty device list. A
missing or denied device cannot be accessed by guessing its ID or alias.

Older unbound credentials retain the existing compatibility behavior until
you save device access in **Connected AI Apps**. The dashboard explains that this
ends legacy access and asks you to confirm; those clients must reconnect.
New connection-bound grants are enforced regardless of that setting.

## Shell commands are opt-in per account

`run_shell`, the managed process tools (`process_start`, `process_read`,
`process_input`, `process_stop`) and `run_shell_as_root` run arbitrary
commands, so they are **off** for new accounts. While off, no AI connection of
the account lists or can call them, even when it was granted the
`shell:exec` or `sudo:exec` scope; a call returns `CAPABILITY_DENIED` with
a short explanation. Status, logs, file and desktop tools are not affected.

To turn them on, open **Connected AI Apps** and switch **Shell commands for AI** on.
The change applies to the next request of every connection, and turning it off
again takes effect just as quickly. Each change is recorded in the activity
audit. The device permission profile and OAuth scopes still have to allow each
command.

Accounts that already held an active shell or sudo grant when this setting was
introduced keep shell commands on, so existing connections continue to work.

## Read device status inside a supporting AI chat

An MCP Apps-enabled host can display **My devices** after an authorized
`list_agents` call. The embedded view shows the current connection's granted
device aliases, online/offline state, and last-seen information; **Refresh
status** requests a fresh read through the host. **Open dashboard** asks the
host to open the authenticated web workspace for enrollment, permissions,
revocation and other sensitive changes.

The view is optional. Hosts without MCP Apps continue to receive the
unchanged structured device list and plain-text tool result. An AI connection
without `agents:read`, or without a grant to a given device, cannot use the
view to discover that device. The view has no independent API, stored tokens,
shell controls or external network access; every refresh uses the same
server-side authorization as `list_agents`.

MCP Apps support varies by AI host and account. A passing SDK/HTTP integration
test is not evidence of a successful embedded display in every host; test
the real target host and its refresh/keyboard behavior before closing that
acceptance requirement.

## Existing integrations and migration

For backwards compatibility, existing OAuth access tokens and refresh grants
without connection identity continue working until the owner first enables
device access controls. The first **Save device access** requires an explicit
confirmation; this activates strict visibility for that account. Previously
issued unbound access tokens are then rejected, and legacy unbound refresh
tokens/authorization codes are invalidated. These old AI connections must
be reauthorized and have their devices selected in the workspace.

This activation applies to all AI connections under that account. It does
not unenroll or restart devices. Reconnection is required only for older
OAuth clients whose existing credentials lack a connection identity.

Disconnecting one identified connection rejects its new requests immediately,
including requests using previously issued access tokens. Already running
device operations cannot be retroactively undone.

## What these controls do not change

- Device selection controls **visibility and selection**, not shell, sudo,
  file-write or other operational privileges. OAuth scopes and agent-local
  policy must also allow each action.
- These cloud controls do not govern independent local stdio MCP sessions.
- Multiple subagents using the same OAuth credential are one connection from
  the server's perspective. They need distinct OAuth authorizations to receive
  different device selections.
- Client display names and redirect hosts are descriptive, not verified proof
  that a named AI vendor operates the connection.

Device sharing changes, disconnections and denied access are recorded in
the account-scoped activity audit without storing raw credentials or output.
