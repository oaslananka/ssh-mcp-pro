import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseArgs } from "../../src/cli.js";
import { formatDoctorText, runDoctor } from "../../src/doctor.js";
import { evaluateNodeVersion } from "../../src/node-policy.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-mcp-doctor-"));
  tempDirs.push(dir);
  return dir;
}

describe("node support policy", () => {
  test.each([
    ["bad-version", false, false],
    ["20.19.0", false, false],
    ["22.24.0", false, false],
    ["24.23.9", false, false],
    ["24.24.0", true, true],
    ["24.25.1", true, true],
    ["25.5.0", true, false],
    ["26.15.0", true, true],
  ])("evaluates Node %s -> ok=%s supportedMajor=%s", (version, ok, supportedMajor) => {
    expect(evaluateNodeVersion(version)).toMatchObject({ ok, supportedMajor });
  });
});

describe("ssh-mcp-pro doctor", () => {
  test("parses doctor and doctor --json without affecting default parseArgs", () => {
    expect(parseArgs(["doctor"])).toMatchObject({ doctor: true });
    expect(parseArgs(["doctor", "--json"])).toMatchObject({ doctor: true, doctorJson: true });
  });

  test("reports structured read-only diagnostics without leaking private keys", () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, ".ssh"), { recursive: true });
    writeFileSync(path.join(dir, ".ssh", "known_hosts"), "example.com ssh-ed25519 AAAA\n");
    const agentConfig = path.join(dir, "agent.json");
    writeFileSync(
      agentConfig,
      JSON.stringify({
        alias: "workstation-1",
        server: "https://ssh-mcp-pro.oaslananka.dev",
        privateKeyPem: "synthetic-private-key-material-TOPSECRET-redacted",
        policy: {
          profile: "read-only",
          version: 3,
          capabilities: { "desktop.view": false, "browser.read": true },
        },
      }),
    );

    const report = runDoctor({
      platform: "linux",
      wsl: true,
      nodeVersion: "24.24.0",
      homeDir: dir,
      cwd: dir,
      env: { SSH_AUTH_SOCK: "/tmp/agent.sock" },
      agentConfigPath: agentConfig,
      which: () => true,
    });

    expect(report.ok).toBe(true);
    expect(report.read_only).toBe(true);
    expect(report.wsl).toBe(true);
    expect(report.agent).toMatchObject({
      enrolled: true,
      alias: "workstation-1",
      profile: "read-only",
      policy_version: 3,
      browser_read: true,
      desktop_view: false,
    });
    expect(JSON.stringify(report)).not.toContain("TOPSECRET");
    expect(report.checks.find((c) => c.id === "desktop_session")).toMatchObject({
      status: "warn",
      error_code: "WSL_DESKTOP_UNSUPPORTED",
    });
    const text = formatDoctorText(report);
    expect(text).toContain("SSH MCP Pro Doctor (OK)");
    expect(text).toContain("(WSL)");
  });

  test("flags unsupported Node 22.24.0 and missing ssh binary as fail", () => {
    const dir = makeTempDir();
    const report = runDoctor({
      platform: "linux",
      wsl: false,
      nodeVersion: "22.24.0",
      homeDir: dir,
      cwd: dir,
      env: {},
      agentConfigPath: path.join(dir, "missing.json"),
      which: () => false,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "node_runtime")).toMatchObject({
      status: "fail",
      error_code: "NODE_VERSION_UNSUPPORTED",
    });
    expect(report.checks.find((c) => c.id === "local_ssh_environment")).toMatchObject({
      status: "fail",
      error_code: "SSH_BINARY_MISSING",
    });
    expect(report.repair_plan.length).toBeGreaterThanOrEqual(2);
    expect(formatDoctorText(report)).toContain("ISSUES FOUND");
  });

  test.each([
    ["darwin", "25.5.0", {}, "pass", "warn"],
    ["win32", "26.15.0", {}, "pass", "pass"],
    ["linux", "24.24.0", { DISPLAY: ":0" }, "pass", "pass"],
    ["linux", "24.24.0", {}, "warn", "pass"],
  ] as const)(
    "evaluates platform=%s node=%s desktop=%s nodeStatus=%s",
    (platform, nodeVersion, env, desktopStatus, nodeStatus) => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, "bad-agent.json"), "{not-json");
      const report = runDoctor({
        platform,
        wsl: false,
        nodeVersion,
        homeDir: dir,
        cwd: dir,
        env,
        agentConfigPath: path.join(dir, "bad-agent.json"),
        which: () => true,
      });
      expect(report.agent.enrolled).toBe(false);
      expect(report.checks.find((c) => c.id === "desktop_session")?.status).toBe(desktopStatus);
      expect(report.checks.find((c) => c.id === "node_runtime")?.status).toBe(nodeStatus);
      expect(report.checks.find((c) => c.id === "local_ssh_environment")?.error_code).toBe(
        "KNOWN_HOSTS_MISSING",
      );
    },
  );

  test.each([
    ["[mcp_servers.ssh-mcp-pro]\ncommand = 'npx'\n", "pass", null],
    ["[[mcp_servers]]\nname = 'ssh-mcp-pro'\n", "fail", "CODEX_TOML_LEGACY_ARRAY"],
  ] as const)("checks .codex/config.example.toml syntax -> %s", (toml, status, code) => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, ".codex"), { recursive: true });
    writeFileSync(path.join(dir, ".codex", "config.example.toml"), toml);
    mkdirSync(path.join(dir, ".ssh"), { recursive: true });
    writeFileSync(path.join(dir, ".ssh", "known_hosts"), "host ssh-ed25519 AAAA\n");
    const report = runDoctor({
      platform: "linux",
      wsl: false,
      nodeVersion: "24.24.0",
      homeDir: dir,
      cwd: dir,
      env: { DISPLAY: ":0" },
      agentConfigPath: path.join(dir, "missing.json"),
      which: () => true,
    });
    expect(report.checks.find((c) => c.id === "codex_example_toml")).toMatchObject({
      status,
      error_code: code,
    });
  });
});
