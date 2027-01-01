# Portable hosted deployment

Use the same release image on Linux Docker Engine or Windows Docker Desktop
(Linux containers). Native Node.js on Windows or Linux is also supported.
The HTTP control plane is a single active instance with persistent SQLite and
signing keys. CLI/stdio and the local dashboard remain separate launch modes.

The hosted service uses an HTTPS origin such as
`https://ssh-mcp-pro.oaslananka.dev`; its MCP resource is the same origin
plus `/mcp`. Preserve this origin when moving a running instance to keep
OAuth and agent identities stable. A reverse proxy or tunnel on the deployment
host must terminate TLS, forward the original host and WebSocket upgrades
(including `/api/agents/connect`), and allow streaming HTTP requests.
Do not expose the application port directly or introduce a second active writer.

## Configuration and secrets

Follow [Doppler configuration](doppler-guide.md) before starting. Use a dedicated
project/config and a scoped read-only service token. No production .env file,
build-time secret injection, CI deployment credential, or hosting-provider
integration is needed. The application accepts environment variables; the
operator's host injects them at runtime.

Provision the private data directory before invoking the hosted entrypoint, even for a new instance. The startup check rejects redirected paths, non-regular or hardlinked identity files, and non-private ownership or ACLs.

The hosted entrypoint validates explicit configuration, rejects missing OAuth
credentials or missing account allowlists in restricted mode, and refuses incomplete or missing data unless
fresh initialization is explicitly enabled. Validation does not print values.
Set `SSH_MCP_HOSTED_INITIALIZE_DATA=true` only for a deliberately new empty
instance. After initialization, set it to `false` in Doppler. A migrated
instance must use its verified existing database and both signing keys.

## Docker Compose

Select a verified release image by immutable digest and the exact external data
volume in Doppler (`SSH_MCP_IMAGE`, `SSH_MCP_DATA_VOLUME`). The Compose file
uses the normal release image, overrides the entrypoint for hosted HTTP,
publishes only on loopback, and checks `/readyz`. The external volume is
never automatically created or removed. Provision a new named volume only for
an intentional new installation; restore or attach the verified existing volume
for migration. Verify the volume is owned by the container service user (UID
1000) with owner-only access before starting.

In the checkout directory, disable implicit Compose .env loading:

```bash
export COMPOSE_DISABLE_ENV_FILE=1
```

In PowerShell:

```powershell
$env:COMPOSE_DISABLE_ENV_FILE = '1'
```

The following commands work in either shell after replacing PROJECT and CONFIG
with the actual Doppler project and config identifiers:

```text
doppler run --no-fallback --project PROJECT --config CONFIG -- docker compose -f compose.production.yml config --quiet
doppler run --no-fallback --project PROJECT --config CONFIG -- docker compose -f compose.production.yml pull
doppler run --no-fallback --project PROJECT --config CONFIG -- docker compose -f compose.production.yml up -d --wait
```

Use `docker compose config --quiet`, not an environment or rendered config dump.
Run the same Doppler-wrapped `up -d --wait` command after changing configuration;
`restart` alone does not refresh container environment variables. Do not run
`down -v` against production data. Docker administrators can access runtime
container environments; protect the Docker daemon and never share inspect
output containing environment values.

The regular `docker-compose.yml` is only for the SSH test fixture.

## Repeatable deploy and moving to another host

The location of the hosted service is recorded in the Doppler `prd` config, not in
anyone's memory. These non-secret values describe where it runs:

| Doppler key | Meaning |
|---|---|
| `SSH_MCP_DEPLOY_HOST_ALIAS` | Device alias of the host (the Tailscale machine name). |
| `SSH_MCP_DEPLOY_TAILSCALE_IP` | Tailscale address used for SSH. |
| `SSH_MCP_DEPLOY_SSH_USER` | SSH user on the host. |
| `SSH_MCP_DEPLOY_DIR` | Directory holding `compose.production.yml` and the deploy script. |
| `SSH_MCP_DEPLOY_BACKUP_DIR` | Where data archives and the previous image reference are kept. |
| `SSH_MCP_DEPLOY_IMAGE_REPO` | Image repository (the image itself is pinned by digest in `SSH_MCP_IMAGE`). |
| `SSH_MCP_DEPLOY_PUBLIC_URL` | Public base URL used for the readiness check. |

`scripts/deploy-hosted.sh` runs on that host and reads everything from Doppler:

```text
deploy-hosted.sh 1.31.1 --dry-run   resolve the release digest and validate its compose file
deploy-hosted.sh 1.31.1             back up the data volume, switch images, verify, restore on failure
deploy-hosted.sh --rollback         return to the image recorded before the last deploy
deploy-hosted.sh --apply            restart the deployed image after a configuration change
```

It pulls the released image, requires its version label to match, validates the
compose file from the same release tag, proves the data volume can be archived
before anything is stopped, stops the service for a consistent SQLite snapshot,
starts the new digest, and confirms both the running container image and the public
`/readyz` (control plane ready and most agents reconnected). If any step after the
stop fails, the previous image is started again.

The host's Doppler token can stay read-only: the script passes the image through the
environment and records the digest it started in `current-image` in the backup
directory. That record wins over `SSH_MCP_IMAGE`, so after a configuration change use
`deploy-hosted.sh --apply` rather than a plain `docker compose up`, which would start
whatever Doppler names. To keep Doppler in step, from a machine with write access:

```text
doppler secrets set --project ssh-mcp-pro --config prd SSH_MCP_IMAGE=<digest printed by the script>
```

To move the service to a new machine: install Docker, Tailscale and Doppler there,
copy `compose.production.yml` and the script to `SSH_MCP_DEPLOY_DIR`, restore the
latest data archive into the volume named by `SSH_MCP_DATA_VOLUME` while the old
writer is stopped, update the `SSH_MCP_DEPLOY_*` values, and follow the host migration
rules above. Never run two writers against the same data.

## Native Windows or Linux

Install the repository's supported Node.js and pinned pnpm versions, and build
from a verified source checkout:

```text
pnpm install --frozen-lockfile
pnpm run build
```

Use the native Doppler configuration described in the guide, with an existing private
service-owned data directory and the loopback bind address. Run from the
checkout directory (the dashboard and installer routes use repository assets).

```text
doppler run --no-fallback --project PROJECT --config CONFIG -- node dist/hosted-http.js --check
doppler run --no-fallback --project PROJECT --config CONFIG -- node dist/hosted-http.js
```

For unattended operation, configure a dedicated systemd service on Linux or
a Windows Task Scheduler startup task under the service account. Use the exact
installed Doppler executable and Node executable, the checkout as the working
directory, and the same Doppler arguments. Scope the CLI token to that
directory under the service account; do not put token values in unit files,
task arguments, repository files or service logs. Configure restart on failure
and verify supervised stop/start before production use. The native command
must not be run simultaneously with the container against the same data.

## Local data permissions

On POSIX hosts the remote store creates new database files with owner-only
permissions (`0600`) before SQLite initializes, and restricts existing database
and SQLite sidecar files (`-wal`, `-shm`, `-journal`) when opening the store.
New directories are created with `0700`; existing directories are not modified.
Use a dedicated service-owned data directory that other users cannot modify or
traverse. On a deployment using an existing volume, verify its ownership and
access policy separately. A final-component symbolic link for the database or
its sidecars is rejected: configure the actual file path instead. Windows
operators must enforce the equivalent access policy using filesystem ACLs.

## Encrypted backup recovery gate

Before changing the hosted image, validate a fresh offsite encrypted SQLite
and signing-key backup on an independent recovery host. Follow
[offline backup restore verification](backup-restore-verification.md).
Passing offline integrity checks alone is **not** production restore or
rollback acceptance: demonstrate a controlled service startup and signed
agent/client action before authorizing the release.

For a host migration, record the exact prior image and ingress configuration.
Rehearse restore, OAuth, signed agent/client actions, persistence and rollback
on an isolated target first. Stop the old writer before the final consistent
snapshot and transfer. Start the new writer with the same identities, verify
readiness, the dashboard, both configured OAuth providers, MCP authorization,
WebSocket reconnection and persisted data, then switch ingress. Keep the old
image/data and route available for a verified rollback; never start two writers.
If the new deployment has accepted writes, reconcile them before rolling back.
The [mandatory authorization compatibility preflight](backup-restore-verification.md#mandatory-authorization-compatibility-preflight-for-rollback)
must pass for the latest authoritative snapshot and independently verified
source and target release digests before a recovery writer starts. No
cross-release downgrade is currently certified; preserve the current writer
when the gate fails, even if database integrity passes.
Remove the obsolete deployment only after acceptance. Do not rotate signing keys
or recreate provider OAuth applications as a side effect of this migration.

## GitHub production deployment

The stable Release workflow dispatches Docker. After verifying the published
GHCR image, **Deploy production** records a production deployment with its
immutable digest. The active VPS polls GitHub and claims that record. GitHub
Actions and the repository's Deployments history show the host result. The
Docker push is not itself a production deployment.

The VPS makes outbound HTTPS requests to GitHub and GHCR. There is no inbound
GitHub connection, runner installed on the VPS, SSH key, Tailscale rule or
server IP in GitHub. On a move, install the same service and timer on the new
VPS and move the existing production configuration. Disable the old poller
before enabling the new one: the hosted database still has exactly one writer.

To enable:

1. Transfer the existing verified hosted configuration and recovery procedure.
   Install `scripts/pull-hosted-deployment.sh` as
   `/usr/local/libexec/ssh-mcp-pro/pull-hosted-deployment` and install the
   service and timer units from `deploy/systemd`. These stay disabled by
   default.
2. Give the host a repository-only GitHub credential with Deployments write
   access to report progress and result. Provide it at
   `/etc/ssh-mcp-pro/github-deployments` as a root-readable-only file; the
   unit loads it with systemd credentials. Do not use a broad account PAT.
   A writable credential is not exposed to GitHub workflows or pull requests.
3. Install `scripts/verified-production-deploy.sh` as the root-owned
   `verified-production-deploy` gate, and `scripts/deploy-hosted.sh` as
   `deploy-hosted` in the same directory. Provision the two host adapters:
   `recovery-preflight VERSION DIGEST` verifies the independent encrypted
   recovery and source/target authorization evidence, including authorization
   for the existing rollback flow; `record-hosted-image VERSION DIGEST`
   records the digest only after the deployment succeeds. No app secret has
   to leave the VPS, and the gate refuses missing adapters. A failed or
   unverified rollback must not report success.
4. Test the handoff, deploy and restore in isolation before creating
   `/etc/ssh-mcp-pro/production-deploy.enabled`, enabling the timer, and
   setting repository variable `SSH_MCP_AUTO_DEPLOY_ENABLED=true`.
   The four possible visible states are queued, in progress, success and
   failure. A host that never claims a request causes a failed Actions run.

### On-host recovery mode

An operator who accepts the risks below can install
`scripts/on-host-recovery-preflight.sh` as `recovery-preflight` and
`scripts/record-hosted-image.sh` as `record-hosted-image`. The preflight refuses a
downgrade and takes a fresh backup through the systemd unit named by
`SSH_MCP_BACKUP_UNIT`, which must verify its own archive and write it to
`SSH_MCP_BACKUP_ARCHIVE_DIR`. Set both, the service user and the Doppler directory in
a drop-in for `ssh-mcp-production-deploy.service`, and store the credential with
`sudo bash set-deployment-credential.sh`.

This mode is weaker than the recovery gate above:

- The preflight does not copy anything off the host. Losing the host disk loses the
  data and these backups together.
- The automatic restore of the previous image is not a certified rollback. If the
  failed release already changed the database, the older release runs on that data
  unattended and may not honour newer authorization decisions.
