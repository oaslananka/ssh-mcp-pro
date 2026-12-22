import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { readSupervisorEnrollment } from "../../src/remote/agent-supervisor-enrollment.js";
import { acquireSupervisorLease } from "../../src/remote/agent-supervisor-lease.js";
import { buildSystemdTrialDefinition } from "../../src/remote/agent-systemd-migration.js";
import { refreshSystemdSupervisor } from "../../src/remote/agent-systemd-refresh.js";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";

const unit = "ssh-mcp-pro-agent.service";
const group = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit;

function reference(version: string) {
  return {
    kind: "staged" as const,
    version,
    sha256: "b".repeat(64),
    sourceSha: "a".repeat(40),
  };
}

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-supervisor-refresh-"));
  const config = join(root, "agent.json");
  writeFileSync(
    config,
    JSON.stringify({
      agentId: "agt_fixture",
      alias: "Fixture",
      server: "https://example.invalid",
      websocketUrl: "wss://example.invalid/api/agents/connect",
      ...generateEd25519PemKeyPair(),
      controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
      enrolledAt: nowIso(),
      policy: createAgentPolicy("operations"),
    }),
    { mode: 0o600 },
  );
  mkdirSync(join(root, "updates"), { mode: 0o700 });
  mkdirSync(join(root, "updates", "supervisor"), { mode: 0o700 });
  const journal = new DatabaseSync(join(root, "updates", "supervisor", "runtime.db"));
  new RuntimeUpdateJournal(
    journal,
    "agt_fixture",
    reference("1.35.1"),
    readSupervisorEnrollment(config, "agt_fixture").fingerprint,
  );
  journal.close();
  chmodSync(join(root, "updates", "supervisor", "runtime.db"), 0o600);
  const node = join(root, "node");
  const entry = (version: string) => join(root, "updates", version, "agent.mjs");
  const definition = (version: string) =>
    buildSystemdTrialDefinition(config, node, entry(version), "agt_fixture", reference(version));
  const fragment = join(root, unit);
  writeFileSync(fragment, definition("1.35.1"), { mode: 0o600 });
  const user = {
    Id: unit,
    LoadState: "loaded",
    Type: "exec",
    FragmentPath: fragment,
    DropInPaths: "",
    NeedDaemonReload: "no",
    MainPID: "0",
    KillMode: "mixed",
    Delegate: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
    ActiveState: "inactive",
    SubState: "dead",
    UnitFileState: "enabled",
    ControlGroup: "",
  };
  const properties = (values: Record<string, string>) =>
    Object.entries(values)
      .map(([key, value]) => key + "=" + value)
      .join("\n");
  const deps = {
    evidence: () => ({
      uid: 1000,
      expectedFragment: fragment,
      show: (scope: "user" | "system") =>
        scope === "system"
          ? properties({ LoadState: "not-found", ActiveState: "inactive" })
          : properties(user),
      assertPrivateEnrollment: () => {},
      readDefinition: (path: string) => readFileSync(path),
      resolveExecutable: (path: string) => path,
    }),
    scan: vi.fn(),
    assertGroupEmpty: vi.fn(),
    verify: vi.fn(async (_config: string, baseline: { version: string }) => ({
      runtimePath: entry(baseline.version),
    })),
    stage: vi.fn(async (_config: string, version: string) => reference(version)),
    reload: vi.fn(),
  };
  return {
    config,
    fragment,
    user,
    deps,
    definition,
    unitText: () => readFileSync(fragment, "utf8"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe.skipIf(process.platform !== "linux")("systemd supervisor refresh", () => {
  test("repoints a stopped unit at the verified release without starting it", async () => {
    const f = fixture();
    try {
      const result = await refreshSystemdSupervisor(f.config, "1.40.8", f.deps);
      expect(f.unitText()).toBe(f.definition("1.40.8").toString("utf8"));
      expect(f.deps.reload).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        refresh: "updated",
        previousVersion: "1.35.1",
        version: "1.40.8",
        nextCommands: ["systemctl --user start " + unit],
      });
    } finally {
      f.cleanup();
    }
  });

  test("keeps a retained lease and asks for its explicit recovery", async () => {
    const f = fixture();
    try {
      const enrollment = readSupervisorEnrollment(f.config, "agt_fixture");
      acquireSupervisorLease(join(f.config, "..", "updates", "supervisor"), {
        deviceId: enrollment.deviceId,
        enrollmentFingerprint: enrollment.fingerprint,
        native: { kind: "systemd", scope: "user", unit, group, invocation: "c".repeat(32) },
      });
      Object.assign(f.user, { ActiveState: "failed", SubState: "failed" });
      const result = await refreshSystemdSupervisor(f.config, "1.40.8", f.deps);
      expect(f.deps.assertGroupEmpty).toHaveBeenCalledWith(group);
      expect(result.nextCommands[0]).toMatch(/update recover-systemd --maintenance [a-f0-9-]{36}$/);
      expect(result.nextCommands[1]).toBe("systemctl --user start " + unit);
    } finally {
      f.cleanup();
    }
  });

  test("leaves a running unit, a modified unit and a newer supervisor untouched", async () => {
    const f = fixture();
    try {
      const original = f.unitText();
      f.user.MainPID = "42";
      await expect(refreshSystemdSupervisor(f.config, "1.40.8", f.deps)).rejects.toThrow(/stopped/);
      f.user.MainPID = "0";
      await expect(refreshSystemdSupervisor(f.config, "1.30.0", f.deps)).rejects.toThrow(/older/);
      expect(f.unitText()).toBe(original);
      writeFileSync(f.fragment, original.replace("Restart=no", "Restart=always"));
      await expect(refreshSystemdSupervisor(f.config, "1.40.8", f.deps)).rejects.toThrow(
        /does not match/,
      );
      expect(f.deps.reload).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  test("reports an already current supervisor without rewriting it", async () => {
    const f = fixture();
    try {
      await expect(refreshSystemdSupervisor(f.config, "1.35.1", f.deps)).resolves.toMatchObject({
        refresh: "unchanged",
      });
      expect(f.deps.reload).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });
});
