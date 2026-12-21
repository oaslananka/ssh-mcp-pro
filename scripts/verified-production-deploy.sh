#!/usr/bin/env bash
# Host adapter for the existing hosted deployment script. Refuses an incomplete host setup.
set -euo pipefail
umask 077
[[ "$#" == 2 && "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$2" =~ ^sha256:[a-f0-9]{64}$ ]]
version="$1" digest="$2"
bin=/usr/local/libexec/ssh-mcp-pro
for helper in recovery-preflight deploy-hosted record-hosted-image; do
  path="$bin/$helper"
  [[ -f "$path" && ! -L "$path" && -x "$path" && "$(stat -c '%u:%a' -- "$path")" == 0:755 ]] ||
    { printf 'Missing root-owned production helper: %s\n' "$helper" >&2; exit 1; }
done
"$bin/recovery-preflight" "$version" "$digest"
"$bin/deploy-hosted" "$version" "--expected-digest=$digest"
"$bin/record-hosted-image" "$version" "$digest"
