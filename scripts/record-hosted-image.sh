#!/usr/bin/env bash
# `record-hosted-image` adapter: deploy-hosted writes the host's image record itself, so this
# only confirms that the running control plane really is the digest that was approved.
set -euo pipefail
[[ "$#" == 2 && "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$2" =~ ^sha256:[a-f0-9]{64}$ ]]
digest="$2"
project="${SSH_MCP_COMPOSE_PROJECT:-ssh-mcp-pro-hosted}"

container="$(docker ps --quiet \
  --filter "label=com.docker.compose.project=$project" \
  --filter "label=com.docker.compose.service=control-plane")"
[[ "$container" =~ ^[a-f0-9]+$ ]]
image="$(docker inspect "$container" --format '{{.Config.Image}}')"
[[ "$image" == *"@$digest" ]] || { echo "record-hosted-image: running $image, not $digest" >&2; exit 1; }
