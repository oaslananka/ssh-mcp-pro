import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import { privateLeaseFixture } from "../helpers/private-supervisor-fixture.js";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { readSupervisorEnrollment } from "../../src/remote/agent-supervisor-enrollment.js";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";
import { acquireSupervisorLease } from "../../src/remote/agent-supervisor-lease.js";
import {
  authorizeWindowsRecoveryRequest,
  consumeWindowsRecoveryRequest,
} from "../../src/remote/agent-supervisor-recovery-request.js";
import { prepareWindowsOwnerRecovery } from "../../src/remote/agent-windows-owner-recovery.js";
import { buildWindowsTaskHost } from "../../src/remote/agent-windows-supervisor.js";
import { readAgentUpdateStatus } from "../../src/remote/agent-update-status.js";
import type { WindowsTaskSnapshot } from "../../src/remote/agent-windows-task-maintenance.js";

const device = "agt_fixture";
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
function fixture() {
  const root = privateLeaseFixture("ssh-windows-owner-recovery-");
  const config = join(root, "agent.json");
  const identity = JSON.stringify({
    agentId: device,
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
  const dbPath = join(directory, "runtime.db");
  writeFileSync(dbPath, "", { mode: 0o600 });
  const db = new DatabaseSync(dbPath);
  try {
    new RuntimeUpdateJournal(db, device, baseline, enrollment.fingerprint);
  } finally {
    db.close();
  }
  acquireSupervisorLease(directory, {
    deviceId: device,
    enrollmentFingerprint: enrollment.fingerprint,
    native: {
      kind: "windows-job",
      jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
      session: { sessionId: 2, authenticationId: "b".repeat(16), userSid: "S-1-5-21-100" },
      logonProof: { ciphertext: "c".repeat(64), digest: "d".repeat(64) },
    },
  });
  const marker = join(directory, "supervisor.lock");
  const original = readFileSync(marker);
  const id = JSON.parse(original.toString()).id as string;
  const entry = join(root, "updates", "1.20.0", "agent.mjs");
  const node = join(root, "node.exe");
  const definition = Buffer.from("synthetic native XML");
  const task: WindowsTaskSnapshot = {
    action: buildWindowsTaskHost(
      node,
      entry,
      [device, baseline.version, baseline.sha256, baseline.sourceSha],
      process.env.SystemRoot!,
      config,
    ),
    state: "Ready",
    enabled: true,
    enginePid: 0,
    definition: definition.toString("base64"),
    definitionSha256: createHash("sha256").update(definition).digest("hex"),
  };
  const deps = {
    capture: vi.fn(() => task),
    verify: vi.fn(async () => ({ runtimePath: entry })),
    trustedNode: vi.fn(),
  };
  return {
    config,
    identity,
    directory,
    enrollment,
    marker,
    original,
    id,
    entry,
    node,
    task,
    deps,
    request: join(directory, "supervisor-recovery-request.json"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test.skipIf(process.platform !== "win32")(
  "owner recovery authorizes only the exact stopped native task and consumes that request once",
  async () => {
    const f = fixture();
    try {
      expect(readAgentUpdateStatus(f.config, "unknown")).toMatchObject({
        recoveryLeaseId: f.id,
        connection: "not_verified",
      });
      const result = await prepareWindowsOwnerRecovery(f.config, f.id, f.deps);
      expect(result).toMatchObject({
        recovery: "authorized",
        leaseId: f.id,
        connection: "not_verified",
        nextCommand: "Start-ScheduledTask -TaskName ssh-mcp-pro-agent -TaskPath \\",
      });
      expect(f.deps.trustedNode).toHaveBeenCalledWith(f.node);
      expect(f.deps.verify).toHaveBeenCalledWith(f.config, baseline);
      expect(() =>
        authorizeWindowsRecoveryRequest(f.directory, f.enrollment, f.id, f.task.definitionSha256),
      ).toThrow(/already exists/i);
      expect(() =>
        consumeWindowsRecoveryRequest(
          f.directory,
          () => f.enrollment,
          () => "0".repeat(64),
        ),
      ).toThrow(/task identity/i);
      expect(existsSync(f.request)).toBe(true);
      expect(
        consumeWindowsRecoveryRequest(
          f.directory,
          () => f.enrollment,
          () => f.task.definitionSha256,
        ),
      ).toBe(f.id);
      expect(
        consumeWindowsRecoveryRequest(
          f.directory,
          () => f.enrollment,
          () => {
            throw Error("no request");
          },
        ),
      ).toBeUndefined();
      expect(readFileSync(f.marker)).toEqual(f.original);
      expect(readFileSync(f.config, "utf8")).toBe(f.identity);
    } finally {
      f.cleanup();
    }
  },
  120000,
);

test.skipIf(process.platform !== "win32")(
  "owner recovery refuses changed task, invalid confirmation or stale authorization without altering the enrollment",
  async () => {
    const f = fixture();
    try {
      await expect(prepareWindowsOwnerRecovery(f.config, "wrong", f.deps)).rejects.toThrow(
        /confirmation/i,
      );
      f.deps.capture.mockReturnValueOnce({ ...f.task, state: "Running", enginePid: 123 });
      await expect(prepareWindowsOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(/stopped/i);
      f.deps.capture.mockReturnValueOnce({
        ...f.task,
        action: { ...f.task.action, arguments: "foreign" },
      });
      await expect(prepareWindowsOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /definition/i,
      );
      f.deps.verify.mockResolvedValueOnce({ runtimePath: "foreign" });
      await expect(prepareWindowsOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(
        /staged entry/i,
      );
      f.deps.capture
        .mockReturnValueOnce(f.task)
        .mockReturnValueOnce({ ...f.task, definitionSha256: "0".repeat(64) });
      await expect(prepareWindowsOwnerRecovery(f.config, f.id, f.deps)).rejects.toThrow(/changed/i);
      expect(existsSync(f.request)).toBe(false);
      authorizeWindowsRecoveryRequest(
        f.directory,
        f.enrollment,
        f.id,
        f.task.definitionSha256,
        1000,
      );
      expect(
        consumeWindowsRecoveryRequest(
          f.directory,
          () => f.enrollment,
          () => f.task.definitionSha256,
          301001,
        ),
      ).toBeUndefined();
      expect(existsSync(f.request)).toBe(false);
      expect(readFileSync(f.marker)).toEqual(f.original);
    } finally {
      f.cleanup();
    }
  },
  120000,
);

test.skipIf(process.platform === "win32")(
  "Windows recovery cannot be authorized or consumed on another platform",
  async () => {
    await expect(prepareWindowsOwnerRecovery("unused", "unused")).rejects.toThrow(/Windows/i);
    expect(() =>
      authorizeWindowsRecoveryRequest(
        "unused",
        { deviceId: device, fingerprint: "a".repeat(64) },
        "unused",
        "b".repeat(64),
      ),
    ).toThrow(/Windows/i);
    expect(() =>
      consumeWindowsRecoveryRequest(
        "unused",
        () => {
          throw Error("unexpected");
        },
        () => {
          throw Error("unexpected");
        },
      ),
    ).toThrow(/Windows/i);
  },
);
