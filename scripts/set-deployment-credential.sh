#!/usr/bin/env bash
# Stores the GitHub credential the deployment poller reports with. Run on the host with sudo.
# The value is typed at a hidden prompt, never passed as an argument.
set -euo pipefail
umask 077
[[ "$(id -u)" == 0 ]] || { echo 'Run with sudo' >&2; exit 1; }
file=/etc/ssh-mcp-pro/github-deployments
read -r -s -p 'Fine-grained GitHub token (input is hidden): ' token
echo
[[ "$token" =~ ^github_pat_[A-Za-z0-9_]{20,}$ ]] || { echo 'That is not a fine-grained token' >&2; exit 1; }
GH_TOKEN="$token" gh api 'repos/oaslananka/ssh-mcp-pro/deployments?per_page=1' >/dev/null ||
  { echo 'GitHub rejected the token' >&2; exit 1; }
install -d -m 755 /etc/ssh-mcp-pro
printf '%s' "$token" > "$file"
chmod 600 "$file"
echo 'Saved.'
