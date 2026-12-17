#!/usr/bin/env bash
# Deploys a released ssh-mcp-pro image to the hosted control-plane host.
#
# Run it ON the host (over Tailscale SSH or through the device agent). Nothing
# about the host is hard coded: the deploy directory, backup directory, image
# repository and public URL come from the Doppler "prd" config (SSH_MCP_DEPLOY_*),
# so moving the service to another machine means updating those values and
# running this script there.
#
#   deploy-hosted.sh 1.31.1            deploy a released version
#   deploy-hosted.sh --rollback        return to the image recorded before the last deploy
#   deploy-hosted.sh 1.31.1 --dry-run  resolve and validate only; change nothing
#
# Safety: the previous image is recorded, the data volume is archived while the
# service is stopped (consistent SQLite snapshot), the new container must report
# healthy and the public readiness endpoint must answer, otherwise the previous
# image is restored. Secrets are never printed.
set -euo pipefail

PROJECT="${SSH_MCP_DOPPLER_PROJECT:-ssh-mcp-pro}"
CONFIG="${SSH_MCP_DOPPLER_CONFIG:-prd}"
# The Doppler service token is scoped to a directory; run from it unless DOPPLER_TOKEN is set.
DOPPLER_DIR="${SSH_MCP_DOPPLER_DIR:-$HOME/Desktop/OPS_WORKSPACE/GITHUB/oaslananka/ssh-mcp-pro}"
REPO_SLUG="${SSH_MCP_GITHUB_REPO:-oaslananka/ssh-mcp-pro}"

MODE="deploy"
VERSION=""
DRY_RUN="false"
for arg in "$@"; do
  case "$arg" in
    --rollback) MODE="rollback" ;;
    --dry-run) DRY_RUN="true" ;;
    -*) echo "Unknown option: $arg" >&2; exit 2 ;;
    *) VERSION="$arg" ;;
  esac
done
if [[ "$MODE" = "deploy" ]] && ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: deploy-hosted.sh <x.y.z> [--dry-run] | --rollback" >&2
  exit 2
fi

if [[ -z "${DOPPLER_TOKEN:-}" ]]; then cd "$DOPPLER_DIR"; fi
cfg() { doppler secrets get "$1" --project "$PROJECT" --config "$CONFIG" --plain; }
# Only SSH_MCP_IMAGE may be overridden from the environment; everything else comes from Doppler.
run_with_config() {
  doppler run --no-fallback --preserve-env="SSH_MCP_IMAGE" --project "$PROJECT" --config "$CONFIG" -- "$@"
}
say() { printf '[deploy] %s\n' "$*"; }

DEPLOY_DIR="$(cfg SSH_MCP_DEPLOY_DIR)"
BACKUP_DIR="$(cfg SSH_MCP_DEPLOY_BACKUP_DIR)"
IMAGE_REPO="$(cfg SSH_MCP_DEPLOY_IMAGE_REPO)"
PUBLIC_URL="$(cfg SSH_MCP_DEPLOY_PUBLIC_URL)"
CURRENT_IMAGE="$(cfg SSH_MCP_IMAGE)"
DATA_VOLUME="$(cfg SSH_MCP_DATA_VOLUME)"
COMPOSE="$DEPLOY_DIR/compose.production.yml"

umask 077
mkdir -p "$DEPLOY_DIR" "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

readyz() { curl -fsS --max-time 10 "$PUBLIC_URL/readyz" 2>/dev/null; }
agents_online() { readyz | jq -r '.agents_online // 0' 2>/dev/null || echo 0; }

wait_ready() {
  local before="$1" tries=0
  while [[ "$tries" -lt 24 ]]; do
    if readyz | jq -e '.ok == true and .control_plane == true' >/dev/null 2>&1; then
      local now
      now="$(agents_online)"
      # Agents reconnect on their own; require most of them back before declaring success.
      if [[ "$now" -ge $(( (before * 3 + 3) / 4 )) ]]; then
        say "ready: $now agents online (was $before)"
        return 0
      fi
    fi
    tries=$((tries + 1))
    sleep 5
  done
  return 1
}

# Starts the given image (the host's Doppler token is read-only, so the image is passed
# through the environment) and proves the running container is really that image.
switch_image() {
  local image="$1" running
  SSH_MCP_IMAGE="$image" run_with_config docker compose -f "$COMPOSE" up -d --wait || return 1
  running="$(docker inspect "$(SSH_MCP_IMAGE="$image" run_with_config docker compose -f "$COMPOSE" ps -q control-plane)" --format '{{.Config.Image}}')" || return 1
  if [[ "$running" != "$image" ]]; then
    echo "Running image is $running, expected $image" >&2
    return 1
  fi
}

if [[ "$MODE" = "rollback" ]]; then
  PREVIOUS="$(cat "$BACKUP_DIR/previous-image" 2>/dev/null || true)"
  if ! [[ "$PREVIOUS" =~ ^[a-z0-9./-]+@sha256:[0-9a-f]{64}$ ]]; then
    echo "No recorded previous image in $BACKUP_DIR/previous-image" >&2
    exit 1
  fi
  say "rolling back to $PREVIOUS"
  [[ "$DRY_RUN" = "true" ]] && { say "dry run: stopping here"; exit 0; }
  BEFORE="$(agents_online)"
  switch_image "$PREVIOUS"
  wait_ready "$BEFORE" || { echo "Rollback did not become ready" >&2; exit 1; }
  exit 0
fi

# 1. Resolve the released image to an immutable digest and check what it claims to be.
say "pulling $IMAGE_REPO:$VERSION"
docker pull --quiet "$IMAGE_REPO:$VERSION" >/dev/null
DIGEST_REF="$(docker image inspect "$IMAGE_REPO:$VERSION" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep "^$IMAGE_REPO@" | head -1)"
IMAGE_VERSION="$(docker image inspect "$IMAGE_REPO:$VERSION" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')"
if [[ -z "$DIGEST_REF" ]] || [[ "$IMAGE_VERSION" != "$VERSION" ]]; then
  echo "Image $IMAGE_REPO:$VERSION is not a verified $VERSION release (label: '$IMAGE_VERSION')" >&2
  exit 1
fi
say "target $DIGEST_REF"
if [[ "$DIGEST_REF" = "$CURRENT_IMAGE" ]]; then say "already running this image"; exit 0; fi

# 2. Use the compose file from the same release tag, validated before it replaces the old one.
curl -fsS "https://raw.githubusercontent.com/$REPO_SLUG/ssh-mcp-pro-v$VERSION/compose.production.yml" -o "$COMPOSE.new"
SSH_MCP_IMAGE="$DIGEST_REF" run_with_config docker compose -f "$COMPOSE.new" config --quiet
say "compose file for v$VERSION is valid"
if [[ "$DRY_RUN" = "true" ]]; then
  rm -f "$COMPOSE.new"
  say "dry run: nothing changed (current: $CURRENT_IMAGE)"
  exit 0
fi

# Prove the backup works while the service is still running, so a permission problem
# can never leave it stopped. The service user's files are private, hence root.
archive_volume() {
  local name="$1"
  docker run --rm --user 0:0 --entrypoint sh -v "$DATA_VOLUME:/data:ro" -v "$BACKUP_DIR:/out" \
    "$DIGEST_REF" -c "tar -czf /out/$name -C /data . && chown $(id -u):$(id -g) /out/$name && chmod 600 /out/$name"
}
say "checking that the data volume can be archived"
archive_volume ".preflight.tar.gz"
rm -f "$BACKUP_DIR/.preflight.tar.gz"

BEFORE="$(agents_online)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
printf '%s' "$CURRENT_IMAGE" > "$BACKUP_DIR/previous-image"
[[ -f "$COMPOSE" ]] && cp "$COMPOSE" "$BACKUP_DIR/compose.production.$STAMP.yml"
mv "$COMPOSE.new" "$COMPOSE"

# 3. Archive the data volume (database and signing keys) while nothing writes to it.
# From here on, any failure brings the previous image back instead of leaving the service down.
STOPPED=1
DONE=0
# shellcheck disable=SC2329  # invoked through the EXIT trap
recover() {
  if [[ "$STOPPED" = 1 ]] && [[ "$DONE" != 1 ]]; then
    say "failed after stopping the service; restarting $CURRENT_IMAGE"
    switch_image "$CURRENT_IMAGE" || true
  fi
}
trap recover EXIT
say "stopping the service for a consistent backup"
run_with_config docker compose -f "$COMPOSE" stop control-plane || true
ARCHIVE="$BACKUP_DIR/data-$STAMP.tar.gz"
archive_volume "data-$STAMP.tar.gz"
say "data archived: $(du -h "$ARCHIVE" | cut -f1)"
# Keep the five newest archives.
find "$BACKUP_DIR" -maxdepth 1 -name 'data-*.tar.gz' -printf '%T@ %p\n' | sort -rn | tail -n +6 | cut -d' ' -f2- | xargs -r rm -f --

# 4. Start the new image; restore the previous one if it does not become ready.
say "starting $DIGEST_REF"
if switch_image "$DIGEST_REF" && wait_ready "$BEFORE"; then
  DONE=1
  say "deployed v$VERSION"
  say "record it for the next restart (needs a Doppler token with write access):"
  say "  doppler secrets set --project $PROJECT --config $CONFIG SSH_MCP_IMAGE=$DIGEST_REF"
  exit 0
fi
say "new image failed its checks; restoring $CURRENT_IMAGE"
switch_image "$CURRENT_IMAGE" || true
DONE=1
wait_ready "$BEFORE" || echo "Previous image is not ready either; data archive: $ARCHIVE" >&2
exit 1
