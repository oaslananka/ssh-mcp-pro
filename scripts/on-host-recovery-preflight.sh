#!/usr/bin/env bash
# On-host `recovery-preflight` adapter for unattended deploys. It refuses a downgrade and
# takes a fresh backup through the host's backup unit, which must verify its own archive.
#
# It does NOT provide off-site recovery or cross-release rollback authorization (see
# docs/deployment.md). Install it only if the operator has accepted both risks.
set -euo pipefail
umask 077
[[ "$#" == 2 && "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$2" =~ ^sha256:[a-f0-9]{64}$ ]]
version="$1"
unit="${SSH_MCP_BACKUP_UNIT:?backup unit is not configured}"
archives="${SSH_MCP_BACKUP_ARCHIVE_DIR:?backup archive directory is not configured}"
project="${SSH_MCP_COMPOSE_PROJECT:-ssh-mcp-pro-hosted}"
fail() {
  echo "recovery-preflight: $*" >&2
  exit 1
}

container="$(docker ps --quiet \
  --filter "label=com.docker.compose.project=$project" \
  --filter "label=com.docker.compose.service=control-plane")"
[[ "$container" =~ ^[a-f0-9]+$ ]] || fail 'expected exactly one running control plane'
running="$(docker inspect "$container" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')"
[[ "$running" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'the running image has no release version'
[[ "$(printf '%s\n%s\n' "$running" "$version" | sort -V | head -n 1)" == "$running" ]] ||
  fail "refusing to downgrade from $running to $version"

started="$(date +%s)"
sudo -n systemctl start "$unit" || fail "backup unit $unit failed"
fresh="$(sudo -n find "$archives" -maxdepth 1 -type f -size +0 -newermt "@$((started - 1))" -print -quit)"
[[ -n "$fresh" ]] || fail "backup unit $unit produced no new archive in $archives"
printf 'recovery-preflight: fresh backup taken before %s -> %s\n' "$running" "$version"
