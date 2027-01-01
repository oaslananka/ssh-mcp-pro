import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// The host scripts run against stand-ins for docker, doppler, curl, sudo and systemctl.
const repo = "ghcr.io/example/ssh-mcp-pro";
const image = (version: string) =>
  `${repo}@sha256:${version.replaceAll(".", "").padStart(64, "0")}`;
const digest = (version: string) => image(version).split("@")[1] ?? "";

const stubs: Record<string, string> = {
  doppler: `
if [[ "$1 $2" == "secrets get" ]]; then cat "$STATE/cfg/$3"; exit 0; fi
while [[ "$1" != "--" ]]; do shift; done
shift
exec "$@"`,
  docker: `
version_of() { local d="\${1##*sha256:}"; d="\${d##+(0)}"; printf '%s.%s.%s' "\${d:0:1}" "\${d:1:2}" "\${d:3}"; }
case "$1" in
  pull) exit 0 ;;
  ps) echo abc123 ;;
  run)
    [[ "$*" =~ /out/([A-Za-z0-9._-]+) ]] && : > "$STATE/backups/\${BASH_REMATCH[1]}" ;;
  image)
    v="$(version_of "$3")"
    [[ "$3" != *@* ]] && v="\${3##*:}"
    case "$5" in
      *RepoDigests*) d="\${v//./}"; printf '%s@sha256:%064d\\n' "$IMAGE_REPO" "$((10#$d))" ;;
      *) echo "$v" ;;
    esac ;;
  inspect)
    case "$4" in
      *Labels*) version_of "$(cat "$STATE/running")" ;;
      *) cat "$STATE/running" ;;
    esac ;;
  compose)
    case "$4" in
      up) printf '%s' "$SSH_MCP_IMAGE" > "$STATE/running"; echo "$SSH_MCP_IMAGE" >> "$STATE/started" ;;
      ps) echo abc123 ;;
    esac ;;
esac`,
  curl: `
if [[ "$*" == */readyz* ]]; then
  [[ "$(cat "$STATE/running")" != "\${BROKEN_IMAGE:-none}" ]] || exit 22
  echo '{"ok":true,"control_plane":true,"agents_online":4}'
else
  : > "\${@: -1}"
fi`,
  sleep: "exit 0",
  sudo: `shift; exec "$@"`,
  systemctl: `
[[ "\${BACKUP_RESULT:-ok}" != failed ]] || exit 1
[[ "\${BACKUP_RESULT:-ok}" == empty ]] || echo archive > "$STATE/archives/daily-new"`,
};

describe.runIf(process.platform === "linux")("unattended deploy on the host", () => {
  let state: string;

  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync("bash", ["-O", "extglob", resolve("scripts", script), ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(state, "bin")}${delimiter}${process.env.PATH}`,
        BASHOPTS: "extglob",
        STATE: state,
        IMAGE_REPO: repo,
        DOPPLER_TOKEN: "stub",
        SSH_MCP_BACKUP_UNIT: "backup@ssh.service",
        SSH_MCP_BACKUP_ARCHIVE_DIR: join(state, "archives"),
        ...env,
      },
    });
  const running = () => readFileSync(join(state, "running"), "utf8");
  const record = () => readFileSync(join(state, "backups", "current-image"), "utf8");

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), "ssh-mcp-deploy-"));
    for (const directory of ["bin", "cfg", "backups", "archives", "deploy"]) {
      mkdirSync(join(state, directory));
    }
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(state, "bin", name), `#!/usr/bin/env bash\nshopt -s extglob\n${body}\n`);
      chmodSync(join(state, "bin", name), 0o755);
    }
    const config: Record<string, string> = {
      SSH_MCP_DEPLOY_DIR: join(state, "deploy"),
      SSH_MCP_DEPLOY_BACKUP_DIR: join(state, "backups"),
      SSH_MCP_DEPLOY_IMAGE_REPO: repo,
      SSH_MCP_DEPLOY_PUBLIC_URL: "http://127.0.0.1",
      SSH_MCP_IMAGE: image("1.50.1"),
      SSH_MCP_DATA_VOLUME: "data",
    };
    for (const [key, value] of Object.entries(config))
      writeFileSync(join(state, "cfg", key), value);
    writeFileSync(join(state, "running"), image("1.50.1"));
  });

  afterEach(() => rmSync(state, { recursive: true, force: true }));

  test("records the deployed image and trusts the record over a stale Doppler value", () => {
    const first = run("deploy-hosted.sh", ["1.51.0", `--expected-digest=${digest("1.51.0")}`]);
    expect(first.stderr + first.stdout).toContain("deployed v1.51.0");
    expect(record()).toBe(image("1.51.0"));

    const second = run("deploy-hosted.sh", ["1.52.0", `--expected-digest=${digest("1.52.0")}`]);
    expect(second.status).toBe(0);
    expect(record()).toBe(image("1.52.0"));
    expect(readFileSync(join(state, "backups", "previous-image"), "utf8")).toBe(image("1.51.0"));
  });

  test("restores the previous image when the new release never becomes ready", () => {
    const result = run("deploy-hosted.sh", ["1.51.0"], { BROKEN_IMAGE: image("1.51.0") });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("restoring");
    expect(running()).toBe(image("1.50.1"));
    expect(existsSync(join(state, "backups", "current-image"))).toBe(false);
    expect(readdirSync(join(state, "backups")).some((name) => name.startsWith("data-"))).toBe(true);
  });

  test("--apply restarts the recorded image, not the one Doppler names", () => {
    writeFileSync(join(state, "backups", "current-image"), image("1.51.0"));
    const result = run("deploy-hosted.sh", ["--apply"]);
    expect(result.status).toBe(0);
    expect(running()).toBe(image("1.51.0"));
  });

  test("the preflight requires a fresh backup", () => {
    const args = ["1.51.0", digest("1.51.0")];
    expect(run("on-host-recovery-preflight.sh", args).status).toBe(0);
    rmSync(join(state, "archives", "daily-new"));
    expect(run("on-host-recovery-preflight.sh", args, { BACKUP_RESULT: "failed" }).status).toBe(1);
    expect(run("on-host-recovery-preflight.sh", args, { BACKUP_RESULT: "empty" }).status).toBe(1);
  });

  test("the preflight refuses a downgrade before touching anything", () => {
    const result = run("on-host-recovery-preflight.sh", ["1.49.6", digest("1.49.6")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to downgrade from 1.50.1 to 1.49.6");
    expect(readdirSync(join(state, "archives"))).toEqual([]);
  });

  test("the image record step rejects a digest that is not running", () => {
    expect(run("record-hosted-image.sh", ["1.50.1", digest("1.50.1")]).status).toBe(0);
    expect(run("record-hosted-image.sh", ["1.51.0", digest("1.51.0")]).status).toBe(1);
  });
});
