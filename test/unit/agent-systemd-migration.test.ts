import { expect, test, vi } from "vitest";
import {
  runSystemdMigration,
  buildSystemdTrialDefinition,
  type SystemdMigrationDependencies,
} from "../../src/remote/agent-systemd-migration.js";

const deviceId = "agt_fixture";
const baseline = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const snapshot = {
  legacy: {
    platform: "systemd-user" as const,
    definition: "YWJj",
    definitionSha256: "c".repeat(64),
    enabled: true,
  },
  mainPid: 123,
  invocationId: "d".repeat(32),
  controlGroup: "/user.slice/fixture/ssh-mcp-pro-agent.service",
  executable: "/opt/node",
  agentEntry: "/opt/ssh-mcp-pro/dist/agent-bin.js",
};
function fixture() {
  const record = { advance: vi.fn(), close: vi.fn() };
  const deps: SystemdMigrationDependencies = {
    inspect: vi.fn(() => snapshot),
    enrollment: vi.fn(() => ({ deviceId, enrollmentFingerprint: "e".repeat(64) })),
    verifyBackup: vi.fn(() => ({ version: "1.19.3", sha256: "f".repeat(64) })),
    verifyOriginal: vi.fn(),
    verifyTarget: vi.fn(async () => "/home/fixture/.sshautomator/updates/1.20.0/agent.mjs"),
    assertTargetUnchanged: vi.fn(async () => {}),
    assertFresh: vi.fn(),
    assertOtherAgentsAbsent: vi.fn(),
    createRecord: vi.fn(() => record),
    assertStopped: vi.fn(),
    stop: vi.fn(),
    replace: vi.fn(),
    start: vi.fn(),
    confirm: vi.fn(async () => {}),
    assertUnchanged: vi.fn(),
  };
  return { record, deps };
}
test("real adapter binds backup and target before changing the native unit", async () => {
  const f = fixture();
  expect(
    await runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, f.deps),
  ).toMatchObject({ migration: "migrated", legacyReadiness: "not_used" });
  expect(f.deps.createRecord).toHaveBeenCalledWith(
    expect.objectContaining({
      deviceId,
      baseline,
      legacy: expect.objectContaining({ backupSha256: "f".repeat(64) }),
    }),
  );
  expect(f.deps.verifyTarget).toHaveBeenCalledBefore(f.deps.stop);
  expect(f.deps.createRecord).toHaveBeenCalledBefore(f.deps.stop);
  expect(f.deps.assertStopped).toHaveBeenCalledBefore(f.deps.replace);
  expect(f.deps.confirm).toHaveBeenCalledWith("trial", expect.anything());
  expect(f.record.advance.mock.calls.flat()).toContain("committed");
  expect(f.record.close).toHaveBeenCalledTimes(1);
});
test("failed signed trial restores exact preserved definition only after proving trial exit and original package", async () => {
  const f = fixture();
  vi.mocked(f.deps.confirm).mockRejectedValueOnce(new Error("invalid proof"));
  expect(
    await runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, f.deps),
  ).toMatchObject({ migration: "rolled_back", legacyReadiness: "legacy_acknowledgement" });
  expect(f.deps.replace).toHaveBeenLastCalledWith(
    expect.any(Buffer),
    Buffer.from(snapshot.legacy.definition, "base64"),
  );
  expect(f.deps.confirm).toHaveBeenLastCalledWith("legacy", expect.anything());
  expect(f.deps.verifyOriginal).toHaveBeenCalledTimes(3);
});
test("uncertain process exit, stale backup, or downgrade never starts another agent", async () => {
  const f = fixture();
  vi.mocked(f.deps.assertStopped).mockImplementation(() => {
    throw Error("remaining process");
  });
  await expect(
    runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, f.deps),
  ).rejects.toThrow(/recovery/i);
  expect(f.deps.start).not.toHaveBeenCalled();
  const g = fixture();
  vi.mocked(g.deps.verifyBackup).mockReturnValue({ version: "1.21.0", sha256: "f".repeat(64) });
  await expect(
    runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, g.deps),
  ).rejects.toThrow(/downgrade/i);
  expect(g.deps.stop).not.toHaveBeenCalled();
});
test("trial definition fixes native containment, exact reference and trusted paths", () => {
  const text = buildSystemdTrialDefinition(
    "/home/fixture/.sshautomator/agent.json",
    "/home/fixture/.sshautomator/legacy-backup/node",
    "/home/fixture/.sshautomator/updates/1.20.0/agent.mjs",
    deviceId,
    baseline,
  ).toString();
  expect(text).toContain("KillMode=mixed");
  expect(text).toContain("Restart=no");
  expect(text).toContain("Environment=PATH=/usr/bin:/bin");
  expect(text).toContain("supervise-systemd");
  expect(text).toContain(baseline.sha256);
  expect(() =>
    buildSystemdTrialDefinition(
      "/tmp/bad%h/agent.json",
      "/opt/node",
      "/opt/agent.mjs",
      deviceId,
      baseline,
    ),
  ).toThrow();
});

test("a staged artifact change after preflight prevents legacy stop", async () => {
  const f = fixture();
  vi.mocked(f.deps.assertTargetUnchanged).mockRejectedValueOnce(new Error("target changed"));
  await expect(
    runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, f.deps),
  ).rejects.toThrow(/recovery/i);
  expect(f.deps.stop).not.toHaveBeenCalled();
  expect(f.deps.start).not.toHaveBeenCalled();
});

test("reconstructed fallback replaces the original untrusted unit instead of re-executing it", async () => {
  const f = fixture();
  const fallback = Buffer.from("trusted reconstructed definition");
  f.deps.reconstructedFallback = () => ({
    node: "/home/fixture/.sshautomator/legacy-reconstruction/node",
    definition: fallback,
  });
  vi.mocked(f.deps.confirm).mockRejectedValueOnce(new Error("invalid trial proof"));
  expect(
    await runSystemdMigration("/home/fixture/.sshautomator/agent.json", deviceId, baseline, f.deps),
  ).toMatchObject({ migration: "rolled_back" });
  expect(f.deps.replace).toHaveBeenLastCalledWith(expect.any(Buffer), fallback);
  expect(f.deps.createRecord).toHaveBeenCalledWith(
    expect.objectContaining({
      legacy: expect.objectContaining({
        definition: snapshot.legacy.definition,
        reconstructedFallback: expect.objectContaining({ definition: fallback.toString("base64") }),
      }),
    }),
  );
});
