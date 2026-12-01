import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { readSupervisorEnrollment } from "../../src/remote/agent-supervisor-enrollment.js";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";
import { acquireSupervisorLease } from "../../src/remote/agent-supervisor-lease.js";
import { consumeSystemdRecoveryRequest } from "../../src/remote/agent-supervisor-recovery-request.js";
import { buildSystemdTrialDefinition } from "../../src/remote/agent-systemd-migration.js";
import { prepareSystemdOwnerRecovery } from "../../src/remote/agent-systemd-owner-recovery.js";

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-owner-recovery-"));
  const config = join(root, "agent.json");
  const deviceId = "agt_fixture";
  const identity = JSON.stringify({
    agentId: deviceId,
    alias: "Fixture",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    enrolledAt: nowIso(),
    policy: createAgentPolicy("operations"),
  });
  writeFileSync(config, identity, { mode: 0o600 });
  const enrollment = readSupervisorEnrollment(config);
  const directory = join(root, "updates", "supervisor");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "runtime.db");
  writeFileSync(path, "", { mode: 0o600 });
  const baseline = {
    kind: "staged" as const,
    version: "1.20.0",
    sha256: "a".repeat(64),
    sourceSha: "b".repeat(40),
  };
  const db = new DatabaseSync(path);
  new RuntimeUpdateJournal(db, deviceId, baseline, enrollment.fingerprint);
  db.close();
  const unit = "ssh-mcp-pro-agent.service";
  const group = "/user.slice/" + unit;
  acquireSupervisorLease(directory, {
    deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    native: { kind: "systemd", scope: "user", unit, group, invocation: "c".repeat(32) },
  });
  const marker = readFileSync(join(directory, "supervisor.lock"));
  const id = JSON.parse(marker.toString()).id as string;
  const node = "/usr/bin/node";
  const entry = join(root, "updates", baseline.version, "agent.mjs");
  const fragment = join(root, unit);
  const definition = buildSystemdTrialDefinition(config, node, entry, deviceId, baseline);
  const properties = {
    Id: unit,
    LoadState: "loaded",
    ActiveState: "failed",
    SubState: "failed",
    Type: "exec",
    FragmentPath: fragment,
    DropInPaths: "",
    UnitFileState: "enabled",
    NeedDaemonReload: "no",
    MainPID: "0",
    ControlGroup: "",
    KillMode: "mixed",
    Delegate: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
  };
  const show = vi.fn((scope: "user" | "system") =>
    Object.entries(
      scope === "user" ? properties : { LoadState: "not-found", ActiveState: "inactive" },
    )
      .map(([key, value]) => key + "=" + value)
      .join("\n"),
  );
  const evidence = {
    uid: 1000,
    expectedFragment: fragment,
    show,
    readDefinition: vi.fn(() => definition),
    resolveExecutable: vi.fn((p: string) => p),
    readProcess: vi.fn(() => {
      throw Error("unexpected process read");
    }),
    readGroup: vi.fn(() => []),
    assertPrivateEnrollment: vi.fn(),
  };
  const verify = vi.fn(async () => ({ runtimePath: entry }));
  const deps = { evidence: () => evidence, scan: vi.fn(), assertGroupEmpty: vi.fn(), verify };
  return {
    config,
    identity,
    directory,
    enrollment,
    marker,
    id,
    baseline,
    entry,
    deps,
    properties,
    evidence,
    definition,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test.skipIf(process.platform !== "linux")(
  "owner command authorizes only an exact stopped supervisor without starting or altering its service",
  async () => {
    const f = fixture();
    try {
      const result = await prepareSystemdOwnerRecovery(f.config, f.id, f.deps);
      expect(result).toMatchObject({
        recovery: "authorized",
        leaseId: f.id,
        connection: "not_verified",
        nextCommand: "systemctl --user start ssh-mcp-pro-agent.service",
      });
      expect(f.deps.verify).toHaveBeenCalled();
      expect(f.deps.scan).toHaveBeenCalled();
      expect(consumeSystemdRecoveryRequest(f.directory, () => f.enrollment)).toBe(f.id);
      expect(readFileSync(join(f.directory, "supervisor.lock"))).toEqual(f.marker);
      expect(readFileSync(f.config, "utf8")).toBe(f.identity);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "owner command refuses running units, wrong IDs, modified definitions and changed native state during verification",
  async () => {
    const f = fixture();
    try {
      const request = join(f.directory, "supervisor-recovery-request.json");
      await expect(prepareSystemdOwnerRecovery(f.config, "wrong", f.deps)).rejects.toThrow(
        /confirmation/i,
      );
      f.properties.ActiveState = "active";
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(/stopped/i);
      f.properties.ActiveState = "failed";
      f.evidence.readDefinition.mockReturnValueOnce(
        Buffer.concat([f.definition, Buffer.from("Restart=always\n")]),
      );
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /definition/i,
      );
      f.deps.verify.mockImplementationOnce(async () => {
        f.properties.ActiveState = "active";
        return { runtimePath: f.entry };
      });
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(/stopped/i);
      expect(existsSync(request)).toBe(false);
      expect(readFileSync(join(f.directory, "supervisor.lock"))).toEqual(f.marker);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "owner authorization rejects every unsupported unit state, identity and changed staged entry",
  async () => {
    const f = fixture();
    try {
      const valid = { ...f.properties };
      for (const change of [
        { SubState: "running" },
        { UnitFileState: "masked" },
        { ControlGroup: "/foreign" },
        { MainPID: "123" },
        { DropInPaths: "/foreign.conf" },
        { NeedDaemonReload: "yes" },
      ]) {
        Object.assign(f.properties, valid, change);
        await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
          /stopped/i,
        );
      }
      Object.assign(f.properties, valid);
      f.evidence.show.mockReturnValueOnce("LoadState=loaded\nActiveState=inactive");
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /system agent service/i,
      );
      f.evidence.show.mockReturnValueOnce("LoadState=not-found\nActiveState=active");
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /system agent service/i,
      );
      const definition = f.definition.toString();
      for (const altered of [
        definition.replace(/^ExecStart=.*$/m, ""),
        definition + definition.split("\n").find((line) => line.startsWith("ExecStart=")) + "\n",
        definition.replace(" supervise-systemd ", " run "),
        definition.replace('"/usr/bin/node"', '"/usr/bin/other"'),
        definition.replace(" supervise-systemd agt_fixture ", " supervise-systemd agt_other "),
      ]) {
        f.evidence.readDefinition.mockReturnValueOnce(Buffer.from(altered));
        await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
          /definition|Usage:/i,
        );
      }
      f.evidence.resolveExecutable.mockReturnValueOnce("/foreign/node");
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /definition/i,
      );
      f.deps.verify.mockResolvedValueOnce({ runtimePath: "foreign" });
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /staged entry/i,
      );
      f.deps.verify.mockImplementationOnce(async () => {
        f.evidence.readDefinition.mockReturnValueOnce(
          Buffer.concat([f.definition, Buffer.from("# changed\n")]),
        );
        return { runtimePath: f.entry };
      });
      await expect(prepareSystemdOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /changed during authorization/i,
      );
      expect(existsSync(join(f.directory, "supervisor-recovery-request.json"))).toBe(false);
      expect(readFileSync(f.config, "utf8")).toBe(f.identity);
    } finally {
      f.cleanup();
    }
  },
);
