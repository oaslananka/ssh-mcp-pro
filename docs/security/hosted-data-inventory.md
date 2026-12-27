# Hosted remote-agent data inventory

**Engineering evidence only — not a privacy notice or terms of service.**
This document describes the repository's remote control-plane source
on 2026-12-27, **not necessarily the version deployed in production**.
It does not claim legal compliance. The published retention periods are in the
[privacy policy](privacy-policy.md).

## Data handled in the remote control plane

| Category | Recorded data | Implementation evidence |
| --- | --- | --- |
| Account identity | GitHub ID/login/name or Google ID/email/name when configured; both when the user connects a second sign-in | SQLite `users` in [remote store](../../src/remote/store.ts) |
| Dashboard sessions | Random browser session token, a stored token hash, user ID and expiry | `dashboard_sessions` in [remote store](../../src/remote/store.ts) and [dashboard](../../src/remote/web-dashboard.ts) |
| OAuth clients/codes | Client identity, redirect URIs, scopes and hashed authorization codes with expiry and use status | `oauth_clients` and `oauth_authorization_codes` in [remote store](../../src/remote/store.ts) |
| OAuth refresh sessions | Hashed rotating refresh tokens bound to OAuth client, user, resource and scopes, with a fixed 30-day maximum lifetime, use/revocation timestamps and family-replay invalidation | `oauth_refresh_tokens` in [remote store](../../src/remote/store.ts) |
| Devices | Alias, public key, policy, status, host metadata and last seen | `agents` in [remote store](../../src/remote/store.ts) |
| Enrollment | Hashed one-time tokens with expiration and use status | `agent_enrollment_tokens` in [remote store](../../src/remote/store.ts) |
| Remote actions | Tool and capability, device, status, times and error code; **never arguments or results** | `actions` in [action store](../../src/remote/store-actions.ts) |
| Security events | Event type/severity/time, optional user/device/action IDs and metadata | `audit_events` in [remote store](../../src/remote/store.ts) |
| Setup totals | Per day, how many times each step of adding a computer was reached and why it stopped (a fixed code). No account, device, address or browser is stored with a total | `setup_counts` in [setup counts](../../src/remote/setup-counts.ts) |
| Hosted plans | Only the account ID is sent to the billing service; the answered plan is kept in memory and never written to the database | [account plans](../../src/remote/account-plans.ts) |
| Local agent credentials | Agent private key, server URL, device ID and execution policy | Local file described in [agent CLI](../../src/remote/agent-cli.ts) |

Remote actions can return stdout, stderr, file output and host logs.
The [executor](../../src/remote/agent-executor.ts) bounds output sizes,
but bounded size is **not** automatic secret redaction. Arguments and
results can contain sensitive host information, so the control plane only
relays them between the AI client and the device. The `args_json` and
`result_json` columns of the action table remain for compatibility and stay empty.

## Expiration and erasure: observed behavior

- Dashboard cookies and session records are valid for 24 hours. Logout
  deletes the current session, while periodic maintenance also deletes
  session rows whose expiration time has passed.
- OAuth authorization codes and device enrollment tokens expire logically
  and can be used only once. The existing minute maintenance tick also
  removes physically expired code/token rows. Non-expired rows are retained
  even if already used.
- Refresh grants are rotated after use, expire after at most 30 days, and can be explicitly revoked through `/oauth/revoke`. Expired refresh records are pruned by the existing maintenance tick. A replayed used refresh token revokes its token family.
- The periodic cleanup also clears in-memory OAuth and connection state.
  It does **not** impose automatic retention/deletion on users, enrolled
  devices or infrastructure logs.
- An hourly pass in [store retention](../../src/remote/store-retention.ts)
  deletes action rows, audit events and setup totals after `ACTIVITY_RETENTION_DAYS`
  (default 365) and clears any arguments or results an earlier version stored. It also deletes OAuth clients older
  than 24 hours that have no connection, token or authorization code.
- `scripts/deploy-hosted.sh` keeps the five newest data archives, which can hold
  records that the live database has already deleted.
- Dashboard **Remove device** revokes/disconnects that device, then deletes
  the device row, associated enrollment token records and its action rows.
  **Audit events remain** for security review. **Revoke** by itself
  changes device status and is not the same as Remove device.
- A signed-in dashboard user can erase their own account through
  `POST /api/dashboard/account/delete` after typing the account label.
  The service disconnects that account's agents, then deletes the user
  row and owned devices, actions, sessions and audit events. A hashed
  account reference is written as `user_self_deleted`. There is still no
  account-level export workflow.

Source: [dashboard](../../src/remote/web-dashboard.ts),
[store](../../src/remote/store.ts),
[OAuth handler](../../src/remote/oauth-handler.ts),
[control plane](../../src/remote/control-plane.ts).

## Deployment and third-party boundaries

The documented [portable hosted deployment](../deployment.md) uses one SQLite
replica and a persistent `/app/data` volume for the database and
signing keys. Redeploying the application does not itself remove the
volume. OAuth login involves GitHub or Google depending on configuration.
Infrastructure access logs, provider-side logs, external processing,
hosting jurisdiction and infrastructure-level backups **cannot be
inferred from the repository's database schema**.

## Verify before drafting a user-facing privacy notice and terms

1. Confirm operator identity, responsible contact and intended account scope.
2. Verify actual hosting region, infrastructure/OAuth processors, logs and
   their configured retention; do not purchase new services to do so.
3. Decide accurate retention and deletion behavior for identities, sessions,
   authorization records, action records and audit events. Explain
   the surviving audit trail after Remove device.
4. Define an actionable access/correction/deletion request process before
   promising rights, methods or timelines.
5. Verify agent/SSH-host data transfer, user responsibilities and any
   external storage or telemetry not visible in these source files.
6. Publish **separate**, reviewed HTTPS privacy and terms documents.
   `SECURITY.md` concerns vulnerability reports; the MIT `LICENSE`
   concerns source licensing. Neither is a substitute.

ChatGPT, Claude and Gemini application metadata must remain
`publishReady: false` until these and the other launch conditions
are genuinely complete. This inventory is engineering
evidence, **not** a published privacy policy.
