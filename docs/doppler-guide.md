# Doppler configuration for hosted ssh-mcp-pro

Use a dedicated Doppler project and separate configs for development,
staging, and the single active production deployment. Reuse an existing
project/config if it matches this service; do not assume names or overwrite an
existing production config. A service token must be scoped to one config,
read-only, and stored securely on the deployment host.

Configure the Doppler CLI under the service account, using the official
[service token guide](https://docs.doppler.com/docs/service-tokens). The host
runs `doppler run --no-fallback --project PROJECT --config CONFIG -- ...`.
Explicit project/config names prevent accidental selection of another
environment. This profile requires a successful fetch before creating or
reconfiguring the service; it does not silently use a stale fallback. Existing
running containers retain their injected runtime environment until recreated.
The Doppler CLI and service token are not part of the image or release CI.

## Required hosted values

Enter these in the selected Doppler config, not in a committed env file.
The example uses the production public origin. Use an isolated HTTPS origin
and independent data/credentials for staging.

| Key | Example or requirement |
| --- | --- |
| `NODE_ENV` | `production` |
| `SSH_MCP_REMOTE_AGENT_CONTROL_PLANE` | `true` |
| `PUBLIC_BASE_URL` | `https://ssh-mcp-pro.oaslananka.dev` |
| `MCP_RESOURCE_URL` | `https://ssh-mcp-pro.oaslananka.dev/mcp` |
| `SSH_MCP_HTTP_HOST` | Docker: `0.0.0.0`; native: `127.0.0.1` |
| `SSH_MCP_HTTP_PORT` | `3000` |
| `SSH_MCP_HTTP_ALLOWED_ORIGINS` | Comma-separated exact trusted origins, including the public origin and any approved AI client origins |
| `AUTH_ALLOW_ALL_USERS` | `false` (restricted; recommended default) or `true` (public OAuth registration) |
| `DATABASE_URL` | Docker: `file:/app/data/sshautomator.db`; native: `file:./data/sshautomator.db` |
| `CONTROL_PLANE_SIGNING_KEY_PATH` | Docker: `/app/data/control-plane-ed25519.json`; native: `./data/control-plane-ed25519.json` |
| `JWT_SIGNING_KEY_PATH` | Docker: `/app/data/jwt-ed25519.json`; native: `./data/jwt-ed25519.json` |
| `SSH_MCP_HOSTED_INITIALIZE_DATA` | `false`; `true` only to initialize a deliberately new empty instance |
| `SSH_MCP_IMAGE` | Docker only: verified `ghcr.io/oaslananka/ssh-mcp-pro@sha256:...` |
| `SSH_MCP_DATA_VOLUME` | Docker only: exact pre-existing named volume |

Configure at least one complete identity provider with its actual OAuth
credentials. In restricted mode (`AUTH_ALLOW_ALL_USERS=false`), each configured
provider requires an explicit non-empty allowlist. Public registration
(`AUTH_ALLOW_ALL_USERS=true`) admits verified identities from the configured
providers without a per-account allowlist; configure both for a choice of GitHub
and Google sign-in. This does not enable anonymous MCP access or grant service
owner privileges. Provider identities remain separate; matching emails do not
link accounts.

| Provider | Credential keys | Callback and allowlist |
| --- | --- | --- |
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `GITHUB_CALLBACK_URL` = public origin + `/oauth/callback/github`; `AUTH_ALLOWED_GITHUB_LOGINS` or `AUTH_ALLOWED_GITHUB_IDS` |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `GOOGLE_CALLBACK_URL` = public origin + `/oauth/callback/google`; `AUTH_ALLOWED_GOOGLE_EMAILS` or `AUTH_ALLOWED_GOOGLE_SUB_IDS` |

Before enabling public registration, validate tenant isolation, owner-only
metrics, capacity and rate limits. The Google OAuth consent screen must allow
the intended external users, not just the provider test accounts.

Register the dashboard callbacks `/auth/callback/github` and
`/auth/callback/google` with the applicable providers as well. Keep the
production public origin and callback registrations unchanged during migration.
Do not copy real identities into public examples.

Optional settings (owner identities, reviewer credentials, OpenAI challenge,
logging, HTTP/session limits, agent limits, telemetry and OAuth lifetimes)
belong in the same config when needed. See [configuration reference](reference/configuration.md)
and the explicit environment allowlist in [production Compose](../compose.production.yml).
Legacy SSE and remote-agent MCP passthrough must remain disabled in this profile.

## Operational boundaries

- The Doppler configuration is the source for deployment settings. Do not load
  production values from a local .env file or merge unrelated project secrets
  into the runtime environment.
- Pass only application variables to the container; protect host access to
  Docker because environment values are visible to authorized administrators.
- OAuth credentials and reviewer credentials are secrets. SQLite and its two
  existing signing-key files are persistent application state, not disposable
  config; keep independently recoverable encrypted backups.
- Restart a native service or recreate the container using the Doppler-wrapped
  deployment command after changing configuration. Do not place service tokens,
  OAuth credentials, access tokens, callback codes or full environment dumps
  in logs, issues or shell history.
- Validate login, issuer/audience, authorization, agent enrollment and signing
  continuity after any migration. Never enable anonymous access as a workaround.

See [portable hosted deployment](deployment.md) for commands and the
recovery gate. The CLI/stdio and local development modes remain independent.
