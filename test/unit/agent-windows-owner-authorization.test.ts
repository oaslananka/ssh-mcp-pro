import { resolve, join, dirname } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { prepareWindowsOwnerRecovery } from "../../src/remote/agent-windows-owner-recovery.js";
const native = vi.hoisted(() => ({
  status: vi.fn(),
  enrollment: vi.fn(),
  lease: vi.fn(),
  authorize: vi.fn(),
  capture: vi.fn(),
  root: vi.fn(),
  trusted: vi.fn(),
  inspect: vi.fn(),
  verify: vi.fn(),
  attestation: vi.fn(),
  gh: vi.fn(),
}));
vi.mock("../../src/remote/agent-update-status.js", () => ({
  readAgentUpdateStatus: native.status,
}));
vi.mock("../../src/remote/agent-supervisor-enrollment.js", () => ({
  readSupervisorEnrollment: native.enrollment,
}));
vi.mock("../../src/remote/agent-supervisor-lease.js", () => ({
  readSupervisorLeaseRecord: native.lease,
}));
vi.mock("../../src/remote/agent-supervisor-recovery-request.js", () => ({
  authorizeWindowsRecoveryRequest: native.authorize,
}));
vi.mock("../../src/remote/agent-windows-task-maintenance.js", () => ({
  createWindowsTaskMaintenance: () => ({ capture: native.capture }),
}));
vi.mock("../../src/remote/agent-windows-tree-permissions.js", () => ({
  windowsRoot: native.root,
  assertWindowsOwnedTree: native.trusted,
}));
vi.mock("../../src/remote/agent-windows-supervisor.js", () => ({
  inspectWindowsRecoveryAction: native.inspect,
}));
vi.mock("../../src/remote/agent-supervisor-store.js", () => ({
  verifyStagedReference: native.verify,
}));
vi.mock("../../src/remote/agent-update-attestation.js", () => ({
  verifyPublicReleaseAttestation: native.attestation,
}));
vi.mock("../../src/remote/agent-trusted-windows-tools.js", () => ({
  windowsGhAttestationCommand: native.gh,
}));
const config = resolve("fixture", "agent.json");
const id = "12345678-1234-4234-8234-123456789abc";
const enrollment = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
const identity = {
  kind: "windows-job",
  jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32),
  session: { sessionId: 1, authenticationId: "a".repeat(16), userSid: "S-1-5-21-100" },
  logonProof: { ciphertext: "c".repeat(64), digest: "d".repeat(64) },
};
const lease = { id, binding: { native: identity } };
const status = {
  recoveryLeaseId: id,
  deviceId: enrollment.deviceId,
  migration: { phase: "committed", platform: "windows-task" },
};
const task = {
  state: "Ready",
  enabled: true,
  enginePid: 0,
  definitionSha256: "e".repeat(64),
  action: { execute: "fixture", arguments: "fixture" },
};
const baseline = {
  kind: "staged",
  version: "1.20.0",
  sha256: "f".repeat(64),
  sourceSha: "b".repeat(40),
};
const selection = { node: "C:\\fixture\\node.exe", entry: "C:\\fixture\\agent.mjs", baseline };
beforeEach(() => {
  vi.resetAllMocks();
  native.root.mockReturnValue("C:\\Windows");
  native.status.mockReturnValue(status);
  native.enrollment.mockReturnValue(enrollment);
  native.lease.mockReturnValue(lease);
  native.capture.mockReturnValue(task);
  native.inspect.mockReturnValue(selection);
  native.verify.mockImplementation(async (_config, _baseline, verify) => {
    await verify(selection.entry, baseline.sha256, baseline.sourceSha, fetch);
    return { runtimePath: selection.entry };
  });
  native.authorize.mockReturnValue(300000);
});
test("owner authorization orchestrates native, staged and enrollment verification before the one-use request", async () => {
  expect(await prepareWindowsOwnerRecovery(config, id)).toMatchObject({
    recovery: "authorized",
    leaseId: id,
    connection: "not_verified",
    expiresAt: new Date(300000).toISOString(),
  });
  expect(native.trusted).toHaveBeenCalledWith(selection.node, "tool", false);
  expect(native.inspect).toHaveBeenCalledWith(
    task.action,
    config,
    enrollment.deviceId,
    "C:\\Windows",
  );
  expect(native.attestation).toHaveBeenCalledWith(
    selection.entry,
    baseline.sha256,
    baseline.sourceSha,
    fetch,
    native.gh,
  );
  expect(native.authorize).toHaveBeenCalledWith(
    join(dirname(config), "updates", "supervisor"),
    enrollment,
    id,
    task.definitionSha256,
  );
  expect(native.capture).toHaveBeenCalledTimes(2);
  expect(native.enrollment).toHaveBeenCalledTimes(2);
  expect(native.lease).toHaveBeenCalledTimes(2);
});
test("owner authorization rejects ineligible journals and unsealed or foreign leases before native maintenance", async () => {
  for (const change of [
    { recoveryLeaseId: null },
    { recoveryLeaseId: "other" },
    { migration: { phase: "trial_ready", platform: "windows-task" } },
    { migration: { phase: "committed", platform: "systemd-user" } },
  ]) {
    native.status.mockReturnValueOnce({ ...status, ...change });
    await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/eligible/i);
  }
  for (const prior of [
    { id: "wrong", binding: lease.binding },
    { id },
    { id, binding: { native: { kind: "systemd" } } },
    { id, binding: { native: { ...identity, session: undefined } } },
    { id, binding: { native: { ...identity, logonProof: undefined } } },
  ]) {
    native.lease.mockReturnValueOnce(prior);
    await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/sealed/i);
  }
  expect(native.capture).not.toHaveBeenCalled();
  expect(native.authorize).not.toHaveBeenCalled();
});
test("owner authorization rejects disabled, running or inconsistent tasks and changed evidence", async () => {
  for (const change of [{ state: "Running" }, { enabled: false }, { enginePid: 1 }]) {
    native.capture.mockReturnValueOnce({ ...task, ...change });
    await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/stopped/i);
  }
  native.verify.mockResolvedValueOnce({ runtimePath: "foreign" });
  await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/staged entry/i);
  native.capture
    .mockReturnValueOnce(task)
    .mockReturnValueOnce({ ...task, definitionSha256: "0".repeat(64) });
  await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/changed/i);
  native.status.mockReturnValueOnce(status).mockReturnValueOnce({ ...status, migration: null });
  await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/changed/i);
  native.enrollment
    .mockReturnValueOnce(enrollment)
    .mockReturnValueOnce({ ...enrollment, fingerprint: "0".repeat(64) });
  await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/changed/i);
  native.lease.mockReturnValueOnce(lease).mockReturnValueOnce({ ...lease, id: "other" });
  await expect(prepareWindowsOwnerRecovery(config, id)).rejects.toThrow(/changed/i);
  expect(native.authorize).not.toHaveBeenCalled();
});
