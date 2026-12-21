#!/usr/bin/env bash
# Poll the repository from the active production host. The timer requires no inbound access.
set -euo pipefail
umask 077

repo=oaslananka/ssh-mcp-pro
environment=production
task=ssh-mcp-pro-hosted
state_dir="${STATE_DIRECTORY:-/var/lib/ssh-mcp-pro-deploy}"
gate=/usr/local/libexec/ssh-mcp-pro/verified-production-deploy
dry_run=false
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "Usage: pull-hosted-deployment.sh [--dry-run]" >&2; exit 2 ;;
esac

# Runtime directory and credential are owned by the service, not the Git checkout.
if [[ "$dry_run" != true ]]; then
  [[ -d "$state_dir" && ! -L "$state_dir" ]]
  exec 9>"$state_dir/poll.lock"
  flock -n 9 || exit 0
fi

if [[ -n "${CREDENTIALS_DIRECTORY:-}" && -r "$CREDENTIALS_DIRECTORY/github-deployments" ]]; then
  GH_TOKEN="$(cat "$CREDENTIALS_DIRECTORY/github-deployments")"
  export GH_TOKEN
fi
if [[ "$dry_run" != true && -z "${GH_TOKEN:-}" ]]; then
  echo 'Missing repository deployment-status credential' >&2
  exit 1
fi

api() { gh api --hostname github.com "$@"; }
requests="$(api "repos/$repo/deployments?environment=$environment&task=$task&per_page=10")"
candidate="$(jq -c 'map(select(.creator.login == "github-actions[bot]")) | first // empty' <<< "$requests")"
[[ -n "$candidate" ]] || exit 0

readarray -t fields < <(jq -er '[.id,.ref,.sha,.created_at,.payload.version,.payload.digest,.payload.source_sha,.payload.workflow_run] | .[] | if . == null then error("incomplete request") else tostring end' <<< "$candidate")
(( ${#fields[@]} == 8 ))
id="${fields[0]}" tag="${fields[1]}" sha="${fields[2]}" created="${fields[3]}"
version="${fields[4]}" digest="${fields[5]}" source="${fields[6]}" run="${fields[7]}"
[[ "$id" =~ ^[1-9][0-9]*$ && "$run" =~ ^[1-9][0-9]*$ ]]
[[ "$version" =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$ ]]
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ && "$sha" =~ ^[a-f0-9]{40}$ ]]
[[ "$sha" == "$source" && "$tag" == "ssh-mcp-pro-v$version" ]]
created_epoch="$(date -u -d "$created" +%s)"
age=$(( $(date -u +%s) - created_epoch ))
(( age >= -60 && age <= 1500 )) || exit 0

latest_status="$(api "repos/$repo/deployments/$id/statuses?per_page=1" --jq '.[0].state')"
[[ "$latest_status" == queued ]] || exit 0
api "repos/$repo/actions/runs/$run" | jq -e --arg repo "$repo" '
  .path == ".github/workflows/docker.yml" and .event == "workflow_dispatch" and
  .head_branch == "main" and .head_repository.full_name == $repo and .status == "in_progress"
' >/dev/null
api "repos/$repo/actions/runs/$run/jobs?per_page=100" | jq -e '
  any(.jobs[]; .name == "Publish GHCR image" and .conclusion == "success")
' >/dev/null
api "repos/$repo/releases/latest" | jq -e --arg tag "$tag" '
  .tag_name == $tag and .immutable == true and .draft == false and .prerelease == false
' >/dev/null
[[ "$(api "repos/$repo/commits/$tag" --jq .sha)" == "$sha" ]]
if [[ "$dry_run" == true ]]; then
  printf 'Verified request %s for version %s (%s); nothing deployed.\n' "$id" "$version" "$digest"
  exit 0
fi

set_status() {
  api --method POST "repos/$repo/deployments/$id/statuses" \
    -f "state=$1" -f "description=$2" -f "log_url=https://github.com/$repo/actions/runs/$run" \
    -f environment_url=https://ssh-mcp-pro.oaslananka.dev >/dev/null
}
if [[ ! -f "$gate" || -L "$gate" || ! -x "$gate" || "$(stat -c '%u:%a' -- "$gate")" != 0:755 ]]; then
  set_status failure 'Production recovery gate is not provisioned'
  exit 1
fi
set_status in_progress 'Verified release is being applied'
if "$gate" "$version" "$digest" &&
  curl -fsS --retry 4 --retry-all-errors --max-time 10 https://ssh-mcp-pro.oaslananka.dev/readyz |
    jq -e '.ok == true and .control_plane == true' >/dev/null; then
  set_status success 'Exact image and live readiness verified'
else
  set_status failure 'Host deployment or readiness verification failed'
  exit 1
fi
