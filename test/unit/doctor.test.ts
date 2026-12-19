import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseArgs } from "../../src/cli.js";
import { formatDoctorText, runDoctor } from "../../src/doctor.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-mcp-doctor-"));
  tempDirs.push(dir);
  return dir;
}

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
        privateKeyPem: "-----BEGIN PRIVATE KEY-----\nTOPSECRET\n-----END PRIVATE KEY-----",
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

  test("flags unsupported Node 22.22.0 and missing ssh binary as fail", () => {
    const dir = makeTempDir();
    const report = runDoctor({
      platform: "linux",
      wsl: false,
      nodeVersion: "22.22.0",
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
  });
});
