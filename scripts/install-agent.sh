#!/usr/bin/env bash
#
# install-agent.sh — Bootstrap a ssh-mcp-pro outbound agent on a Linux or WSL host.
#
# It installs the published package, enrolls this machine with a one-time
# enrollment token, and registers a systemd service so the agent reconnects
# automatically on boot. Run it once per new device.
#
# Usage:
#   ./install-agent.sh --server <https://control-plane> (--token <token> | --browser) [options]
#
# Options:
#   --server  <url>     Control plane base URL (required)
#   --token   <token>   One-time enrollment token (manual/remote flow)
#   --browser          Approve enrollment through a browser on this same device, no token argument
#   --alias   <name>    Agent alias shown in the fleet (default: hostname)
#   --version <semver>  Package version to install (default: latest)
#   --auto-update      Require verified automatic stable updates (Linux user service; requires gh)
#   --no-auto-update   Keep manual updates
#                      Without either flag, a new Linux user service updates itself when
#                      releases can be verified on this computer (recent GitHub CLI).
#   --system            Install a system-wide service (needs root) instead of a user service.
#                      This is what root gets without the flag too.
#   -h, --help          Show this help and exit
#
# The agent capabilities are fixed by the profile chosen when the enrollment
# token is created on the control plane (read-only / operations / full-admin),
# not by this script.

set -euo pipefail

SERVER=""
TOKEN=""
BROWSER_ENROLL=false
AUTO_UPDATE=""
ALIAS="$(hostname)"
VERSION="latest"
SYSTEM_SCOPE="system"
SCOPE="user"

die() {
  echo "install-agent: $1" >&2
  exit 1
}

usage() {
  sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server)
      SERVER="${2:-}"
      shift 2
      ;;
    --token)
      TOKEN="${2:-}"
      shift 2
      ;;
    --browser)
      BROWSER_ENROLL=true
      shift
      ;;
    --alias)
      ALIAS="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --auto-update)
      AUTO_UPDATE=true
      shift
      ;;
    --no-auto-update)
      AUTO_UPDATE=false
      shift
      ;;
    --system)
      SCOPE="$SYSTEM_SCOPE"
      shift
      ;;
    -h | --help)
      usage 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[[ -n "$SERVER" ]] || die "--server is required"

# A server is often managed as root, where a user service is the wrong fit.
ROOT_DEFAULT=false
if [[ "$SCOPE" == "user" && "$(id -u)" -eq 0 && "$(uname -s)" == "Linux" ]]; then
  [[ "$BROWSER_ENROLL" == "false" ]] ||
    die "this command is approved in a browser on this computer, and it is running as root. On a server, open $SERVER/dashboard, choose Add Device, then 'That computer has no browser', and run the command you get there. On a desktop, run this command again as your normal user, without sudo."
  [[ "$AUTO_UPDATE" != "true" ]] || die "--auto-update needs a user service; run without sudo, or leave the option out"
  SCOPE="$SYSTEM_SCOPE"
  ROOT_DEFAULT=true
fi
if [[ "$BROWSER_ENROLL" == "true" ]]; then
  [[ -z "$TOKEN" ]] || die "--browser and --token cannot be combined"
  [[ "$SCOPE" == "user" ]] || die "--browser only supports user-scoped services; use --token for --system"
else
  [[ -n "$TOKEN" ]] || die "--token is required"
fi
[[ -n "$ALIAS" ]] || die "--alias must not be empty"

if [[ "$(uname -s)" == "Linux" ]] && [[ -r /proc/sys/kernel/osrelease ]] && grep -qi microsoft /proc/sys/kernel/osrelease; then
  echo "install-agent: WSL detected — this installs a Linux agent inside this WSL distro (not the Windows desktop). For Windows desktop control or always-on Windows uptime, run the Windows PowerShell installer on the Windows host." >&2
fi

if [[ "$AUTO_UPDATE" == "true" ]]; then
  [[ "$(uname -s)" == "Linux" && "$SCOPE" == "user" ]] ||
    die "--auto-update currently requires a Linux user systemd service"
  GH_BIN=""
  for candidate in /usr/bin/gh /usr/local/bin/gh; do
    if [[ -x "$candidate" && ! -L "$candidate" ]]; then
      GH_BIN="$candidate"
      break
    fi
  done
  [[ -n "$GH_BIN" ]] ||
    die "Verified automatic updates require root-owned GitHub CLI at /usr/bin/gh or /usr/local/bin/gh. Install gh, re-run with --no-auto-update for manual updates, or test in foreground: npx --yes ssh-mcp-pro@latest remote --server '$SERVER'"
  systemctl --user show --property=LoadState --property=ActiveState -- ssh-mcp-pro-agent.service >/dev/null 2>&1 ||
    die "The Linux user systemd manager is unavailable. Use a regular user session, re-run with --no-auto-update on a systemd host, or test in foreground: npx --yes ssh-mcp-pro@latest remote --server '$SERVER'"
fi

# System installs must not execute a user-managed Node/npm as root.
# The service identity is resolved before installation and reused for enrollment.
if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  PATH="/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin"
  export PATH
  [[ "$(id -u)" -eq 0 ]] || die "--system requires root; re-run with sudo"
  RUN_USER="${SUDO_USER:-root}"
  [[ "$RUN_USER" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*\$?$ ]] || die "invalid service user"
  RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
  [[ -n "$RUN_HOME" && "$RUN_HOME" == /* ]] || die "could not resolve home for service user '$RUN_USER'"
  ROOT_HOME="$(getent passwd root | cut -d: -f6)"
  [[ -n "$ROOT_HOME" && "$ROOT_HOME" == /* ]] || die "could not resolve root home"
  # The service user must be able to read what root installs here.
  umask 022
  if [[ "$ROOT_DEFAULT" == "true" ]]; then
    echo "install-agent: running as root, so the agent is installed for the whole system and runs as '$RUN_USER'. The access you chose for this device limits what AI apps can do."
  fi

  # Keep root's package manager independent of a caller's user npm config.
  export HOME="$ROOT_HOME"
  unset NODE_OPTIONS NODE_PATH NPM_CONFIG_PREFIX npm_config_prefix NPM_CONFIG_USERCONFIG npm_config_userconfig
else
  [[ "$(id -u)" -ne 0 ]] || die "user service must not be installed as root; run without sudo"
  # New user-owned package and service files must not inherit a permissive caller umask.
  umask 077
fi

# Browser setup is for a new device. Preserve an existing identity and service.
AGENT_CONFIG="${SSHAUTOMATOR_AGENT_CONFIG:-$HOME/.sshautomator/agent.json}"
USER_UNIT="${HOME}/.config/systemd/user/ssh-mcp-pro-agent.service"
if [[ "$BROWSER_ENROLL" == "true" || "$AUTO_UPDATE" == "true" ]]; then
  if [[ -e "$AGENT_CONFIG" || -L "$AGENT_CONFIG" ]]; then
    die "This device is already enrolled. Use Recover connection in the dashboard to start the existing agent; do not re-enroll."
  fi
fi

# Linux/WSL onboarding must work without a preinstalled Node.
# Never invoke Linux bootstrap on macOS or use a user-owned runtime in --system scope.
node_meets_policy() {
  local bin="$1"
  "$bin" -e 'const [maj,min]=process.versions.node.split(".").map(Number);process.exit(maj>24 || (maj===24 && min>=24) ? 0 : 1)' >/dev/null 2>&1
}

# What verifying, unpacking and running the official Node build needs on a server.
install_node_requirements() {
  local need=()
  command -v gpgv >/dev/null 2>&1 || need+=(gpgv)
  command -v xz >/dev/null 2>&1 || need+=(xz)
  [[ "$(ldconfig -p 2>/dev/null || true)" == *libatomic.so.1* ]] || need+=(libatomic)
  [[ "${#need[@]}" -gt 0 ]] || return 0
  local packages="${need[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    packages="${packages/xz/xz-utils}"
    packages="${packages/libatomic/libatomic1}"
    echo "install-agent: installing system packages: $packages"
    # Package names come from the fixed list above.
    # shellcheck disable=SC2086
    { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $packages; } >/dev/null ||
      die "could not install $packages; install them and run the same command again"
  elif command -v dnf >/dev/null 2>&1; then
    packages="${packages/gpgv/gnupg2}"
    echo "install-agent: installing system packages: $packages"
    # shellcheck disable=SC2086
    dnf install -y -q $packages >/dev/null ||
      die "could not install $packages; install them and run the same command again"
  else
    die "these are needed first: $packages. Install them and run the same command again."
  fi
}

# When pasted as curl | bash, BASH_SOURCE is empty here, but not inside a
# function. Never source a helper from the caller's working directory then.
SCRIPT_FILE="${BASH_SOURCE[0]:-}"

# Load bootstrap_node_lts from next to this script, or from the published source.
load_node_bootstrap() {
  local helper="" helper_tmp="" script_dir
  if [[ -n "$SCRIPT_FILE" ]]; then
    script_dir="$(cd -- "$(dirname -- "$SCRIPT_FILE")" && pwd)"
    helper="$script_dir/bootstrap-node-lts.sh"
  fi
  if [[ -z "$helper" || ! -f "$helper" ]]; then
    helper_tmp="$(mktemp)"
    if ! curl --proto '=https' --tlsv1.2 -fsSL --retry 2 --max-time 35 -o "$helper_tmp" "https://raw.githubusercontent.com/oaslananka/ssh-mcp-pro/main/scripts/bootstrap-node-lts.sh"; then
      rm -f -- "$helper_tmp"
      die "could not download the official Node bootstrap helper"
    fi
    helper="$helper_tmp"
  fi
  source "$helper"
  if [[ -n "$helper_tmp" ]]; then rm -f -- "$helper_tmp"; fi
}

if [[ "$SCOPE" == "user" ]] &&
   { ! command -v node >/dev/null 2>&1 ||
     ! command -v npm >/dev/null 2>&1 ||
     ! node_meets_policy node; }; then
    if [[ "$(uname -s)" == "Darwin" ]]; then
      die "macOS requires Node.js 24.24.0+ (24 LTS or 26 LTS) before running this installer. Install official Node.js from https://nodejs.org/en/download or run 'brew install node@24', open a new Terminal, and re-run this exact command."
    fi
    load_node_bootstrap
    NODE_BIN="$(bootstrap_node_lts)" || die "could not install verified private Node 26 LTS"
    NPM_BIN="$(dirname "$NODE_BIN")/npm"
    export PATH="$(dirname "$NODE_BIN"):$PATH"
    NPM_CONFIG_PREFIX="$HOME/.local/share/ssh-mcp-pro/npm-global"
    export NPM_CONFIG_PREFIX
    mkdir -p -m 0700 "$NPM_CONFIG_PREFIX"
    chmod 0700 "$NPM_CONFIG_PREFIX"
fi
# Check both the visible directory and the resolved target (including parents).
# Root-owned paths with group/world-writable ancestors are not trusted.
trusted_system_path() {
  local original="$1" resolved current mode
  [[ "$original" == /usr/* || "$original" == /opt/* || "$original" == /bin/* ]] || return 1
  resolved="$(readlink -f -- "$original")" || return 1
  [[ "$resolved" == /usr/* || "$resolved" == /opt/* || "$resolved" == /bin/* ]] || return 1
  for current in "$(dirname "$original")" "$resolved"; do
    while :; do
      [[ -e "$current" && "$(stat -c %u -- "$current")" -eq 0 ]] || return 1
      mode="$(stat -c %a -- "$current")" || return 1
      (( (8#$mode & 8#22) == 0 )) || return 1
      [[ "$current" == "/" ]] && break
      current="$(dirname "$current")"
    done
  done
}

if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  SYSTEM_NODE="${NODE_BIN:-$(command -v node || true)}"
  SYSTEM_NPM="${NPM_BIN:-$(command -v npm || true)}"
  # An explicit NODE_BIN or NPM_BIN is only checked, never replaced.
  if [[ -z "${NODE_BIN:-}${NPM_BIN:-}" ]] &&
    { [[ -z "$SYSTEM_NODE" || -z "$SYSTEM_NPM" ]] ||
      ! trusted_system_path "$SYSTEM_NODE" ||
      ! trusted_system_path "$SYSTEM_NPM" ||
      ! node_meets_policy "$SYSTEM_NODE"; }; then
    echo "install-agent: installing a verified Node 26 LTS for the agent in /opt/ssh-mcp-pro"
    mkdir -p /opt/ssh-mcp-pro
    trusted_system_path /opt/ssh-mcp-pro || die "/opt/ssh-mcp-pro must belong to root and not be writable by others"
    install_node_requirements
    load_node_bootstrap
    NODE_BIN="$(bootstrap_node_lts system)" || die "could not install verified Node 26 LTS"
    NPM_BIN="$(dirname "$NODE_BIN")/npm"
    NPM_CONFIG_PREFIX="/opt/ssh-mcp-pro/npm-global"
    export NPM_CONFIG_PREFIX
    mkdir -p "$NPM_CONFIG_PREFIX"
  fi
fi
# `command -v` can return 1 when `--system` excludes user-local Node/npm.
# Do not let `set -e` turn a missing runtime into a silent exit.
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
NPM_BIN="${NPM_BIN:-$(command -v npm || true)}"
if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  [[ -n "$NODE_BIN" ]] || die "--system needs root-owned system Node.js under /usr or /opt (not a user-local runtime); install system Node.js and retry"
  [[ -n "$NPM_BIN" ]] || die "--system needs root-owned system npm under /usr or /opt (not a user-local npm); install system npm and retry"
else
  [[ -n "$NODE_BIN" ]] || die "node is not installed (need Node 24.24.0+ (24 LTS) or 26 LTS)"
  [[ -n "$NPM_BIN" ]] || die "npm is not installed"
fi
if [[ "$SCOPE" == "user" ]]; then
  [[ -x "$NODE_BIN" && -x "$NPM_BIN" ]] ||
    die "node/npm executable is missing; reinstall verified Node LTS or check your PATH"
fi

if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  trusted_system_path "$NODE_BIN" || die "--system needs root-owned system Node.js under /usr or /opt (not a user-local runtime); install system Node.js and retry"
  trusted_system_path "$NPM_BIN" || die "--system needs root-owned system npm under /usr or /opt (not a user-local npm); install system npm and retry"
  PATH="$(dirname "$NODE_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  export PATH
fi

# Single Node support policy matching package.json engines.node (>=24.24.0; tested LTS majors 24, 26).
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[1]')"
if [[ "$NODE_MAJOR" -lt 24 ]] || { [[ "$NODE_MAJOR" -eq 24 ]] && [[ "$NODE_MINOR" -lt 24 ]]; }; then
  die "Node $("$NODE_BIN" -v) is below the minimum supported 24.24.0; install Node 24.24.0+ (24 LTS) or 26 LTS"
fi

NPM_GLOBAL_PREFIX="$("$NPM_BIN" prefix -g)" || die "could not resolve npm global prefix"
[[ "$NPM_GLOBAL_PREFIX" == /* ]] || die "npm global prefix must be an absolute path"
if [[ "$SCOPE" == "user" && ( ! -d "$NPM_GLOBAL_PREFIX" || ! -w "$NPM_GLOBAL_PREFIX" ) ]]; then
  # A distro-provided Node/npm commonly uses /usr or /usr/local. Do not
  # require sudo for an ordinary device enrollment.
  NPM_CONFIG_PREFIX="$HOME/.local/share/ssh-mcp-pro/npm-global"
  export NPM_CONFIG_PREFIX
  mkdir -p -m 0700 "$NPM_CONFIG_PREFIX"
  NPM_GLOBAL_PREFIX="$("$NPM_BIN" prefix -g)" || die "could not resolve private npm prefix"
  [[ "$NPM_GLOBAL_PREFIX" == "$NPM_CONFIG_PREFIX" ]] || die "npm did not select the private prefix"
fi
if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]] && ! trusted_system_path "$NPM_GLOBAL_PREFIX"; then
  # Debian's /usr/local is writable by a group, for example.
  NPM_CONFIG_PREFIX="/opt/ssh-mcp-pro/npm-global"
  export NPM_CONFIG_PREFIX
  mkdir -p /opt/ssh-mcp-pro "$NPM_CONFIG_PREFIX"
  NPM_GLOBAL_PREFIX="$("$NPM_BIN" prefix -g)" || die "could not resolve npm global prefix"
fi
if [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  trusted_system_path "$NPM_GLOBAL_PREFIX" || die "--system needs a root-owned system npm global prefix (not a user-owned prefix); review npm config and retry"
fi

echo "install-agent: installing ssh-mcp-pro@${VERSION} globally"
# Keep the output to what matters: transitive deprecation and optional native
# build notices are not actionable for someone connecting a device.
"$NPM_BIN" install -g --no-fund --no-audit --loglevel=error "ssh-mcp-pro@${VERSION}"

# npm creates Linux global executable links in <global-prefix>/bin, which
# need not be present in the caller's interactive PATH.
AGENT_BIN="${NPM_GLOBAL_PREFIX}/bin/ssh-mcp-pro-agent"
[[ -f "$AGENT_BIN" && -x "$AGENT_BIN" ]] || die "ssh-mcp-pro-agent missing or not executable at $AGENT_BIN after install"
SERVICE_PATH="$(dirname "$NODE_BIN"):$(dirname "$AGENT_BIN"):/usr/local/bin:/usr/bin:/bin"
case "$SERVICE_PATH" in
  *\"* | *$'\n'* | *$'\r'*) die "runtime paths cannot contain quotes or newlines" ;;
  *) ;;
esac

# No explicit choice: a new device updates itself when the installed agent can
# verify releases here. Anything already on this computer is left as it is.
AUTO_OPTIONAL=false
if [[ -z "$AUTO_UPDATE" && "$SCOPE" == "user" && "$(uname -s)" == "Linux" ]] &&
  [[ ! -e "$AGENT_CONFIG" && ! -L "$AGENT_CONFIG" && ! -e "$USER_UNIT" && ! -L "$USER_UNIT" ]]; then
  echo "install-agent: checking whether this computer can verify automatic updates"
  if /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$HOME" "$AGENT_BIN" update auto-preflight >/dev/null 2>&1 &&
    systemctl --user show --property=LoadState -- ssh-mcp-pro-agent.service >/dev/null 2>&1; then
    AUTO_UPDATE=true
    AUTO_OPTIONAL=true
  else
    echo "install-agent: automatic updates are off (they need a recent GitHub CLI and a user systemd session); installing with manual updates"
  fi
fi

echo "install-agent: enrolling as alias '${ALIAS}'"
if [[ "$BROWSER_ENROLL" == "true" ]]; then
  /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$HOME" "$AGENT_BIN" enroll --server "$SERVER" --browser --alias "$ALIAS"
elif [[ "$SCOPE" == "$SYSTEM_SCOPE" && "$RUN_USER" != "root" ]]; then
  [[ -x /usr/sbin/runuser ]] || die "--system needs /usr/sbin/runuser to enroll as service user '$RUN_USER'"
  /usr/sbin/runuser -u "$RUN_USER" -- /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$RUN_HOME" "$AGENT_BIN" enroll --server "$SERVER" --token "$TOKEN" --alias "$ALIAS"
else
  /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$HOME" "$AGENT_BIN" enroll --server "$SERVER" --token "$TOKEN" --alias "$ALIAS"
fi

if [[ "$AUTO_UPDATE" == "true" ]]; then
  echo "install-agent: installing verified native supervisor and enabling stable updates"
  if /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$HOME" "$AGENT_BIN" update install-systemd; then
    if ! loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then
      echo "install-agent: agent connected, but boot/logout persistence needs administrator approval: sudo loginctl enable-linger $(id -un)" >&2
    fi
    echo "install-agent: connected; verified automatic stable updates enabled"
    echo "install-agent: manage the agent with: ${AGENT_BIN} status (the command is not on PATH; add $(dirname "$AGENT_BIN") to PATH to call it by name)"
    exit 0
  fi
  # Only an optional attempt that left no service behind may continue manually.
  [[ "$AUTO_OPTIONAL" == "true" && ! -e "$USER_UNIT" && ! -L "$USER_UNIT" ]] ||
    die "Automatic service setup was not confirmed (see the reason above). Enrollment is preserved; do not re-enroll. To keep the device connected meanwhile run: ${AGENT_BIN} run. After fixing the cause, finish with: ${AGENT_BIN} update install-systemd. Inspect: systemctl --user status ssh-mcp-pro-agent."
  echo "install-agent: automatic updates could not be set up (see the reason above); continuing with manual updates" >&2
  /usr/bin/env "PATH=$SERVICE_PATH" "HOME=$HOME" "$AGENT_BIN" update auto-disable >/dev/null 2>&1 || true
fi

write_unit() {
  cat <<EOF
[Unit]
Description=ssh-mcp-pro outbound agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${NODE_BIN}" "${AGENT_BIN}" run
Environment="PATH=${SERVICE_PATH}"
Restart=always
RestartSec=5
EOF
}

if [[ "$(uname -s)" == "Darwin" ]]; then
  PLIST_DIR="${HOME}/Library/LaunchAgents"
  mkdir -p "$PLIST_DIR"
  PLIST_PATH="${PLIST_DIR}/io.github.oaslananka.ssh-mcp-pro-agent.plist"
  cat <<EOF >"$PLIST_PATH"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.github.oaslananka.ssh-mcp-pro-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${AGENT_BIN}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${SERVICE_PATH}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
EOF
  launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST_PATH"
  echo "install-agent: macOS LaunchAgent registered and started"
elif [[ "$SCOPE" == "$SYSTEM_SCOPE" && ! -d /run/systemd/system ]]; then
  echo "install-agent: this computer does not run systemd, so the agent was set up but not started. Keep it running with your own process manager, or start it now as '$RUN_USER' with: ${AGENT_BIN} run"
elif [[ "$SCOPE" == "$SYSTEM_SCOPE" ]]; then
  UNIT="/etc/systemd/system/ssh-mcp-pro-agent.service"
  {
    write_unit
    echo "User=${RUN_USER}"
    echo "Environment=HOME=${RUN_HOME}"
    echo ""
    echo "[Install]"
    echo "WantedBy=multi-user.target"
  } >"$UNIT"
  systemctl daemon-reload
  # `enable --now` does not restart an already active agent after re-enrollment.
  # `restart` starts an inactive service and reloads new credentials when active.
  systemctl enable ssh-mcp-pro-agent.service
  systemctl restart ssh-mcp-pro-agent.service
  echo "install-agent: system service started — check 'systemctl status ssh-mcp-pro-agent'"
else
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  {
    write_unit
    echo "WorkingDirectory=%h"
    echo ""
    echo "[Install]"
    echo "WantedBy=default.target"
  } >"${UNIT_DIR}/ssh-mcp-pro-agent.service"
  systemctl --user daemon-reload
  # Ensure an existing agent process reloads the newly enrolled agent identity.
  systemctl --user enable ssh-mcp-pro-agent.service
  systemctl --user restart ssh-mcp-pro-agent.service
  # Allow the user service to keep running after logout / start on boot.
  if ! loginctl enable-linger "$USER" >/dev/null 2>&1; then
    die "loginctl could not enable linger for '$USER'. The agent service started but may stop after logout. Ask an administrator to run: sudo loginctl enable-linger '$USER'. No re-enrollment is required."
  fi
  echo "install-agent: user service started — check 'systemctl --user status ssh-mcp-pro-agent'"
  # WSL stops its Linux instance independently of systemd/linger. Do not
  # promise always-on Windows uptime just because the user unit is enabled.
  if [[ -r /proc/sys/kernel/osrelease ]] && grep -qi microsoft /proc/sys/kernel/osrelease; then
    echo "install-agent: WSL note: systemd/linger cannot keep WSL running after Windows suspends the instance. For always-on Windows use the native Windows agent; WSL startup requires separate host configuration." >&2
  fi
fi

echo "install-agent: done. Verify with: ${AGENT_BIN} status (add $(dirname "$AGENT_BIN") to PATH to call ssh-mcp-pro-agent by name)"
