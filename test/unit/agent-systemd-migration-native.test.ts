import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import {
  native,
  device,
  unit,
  baseline,
  oldNode,
  oldEntry,
  original,
  fixture,
  journalReady,
} from "../helpers/systemd-migration-adapter-fixture.js";

test.skipIf(process.platform !== "linux")(
  "native adapter keeps definition and enrollment bound through stop, replace, start and journal readiness",
  async () => {
    const f = fixture();
    f.deps.assertFresh();
    f.deps.assertOtherAgentsAbsent(123);
    expect(f.scan).toHaveBeenCalledWith(1000, 123);
    const backup = await f.deps.verifyBackup(f.snapshot);
    expect(backup.version).toBe("1.19.3");
    await f.deps.verifyOriginal(f.snapshot, backup.sha256);
    expect(native.verifySource).toHaveBeenCalledWith(
      expect.stringContaining("legacy-backup"),
      oldNode,
      oldEntry,
      {
        deviceId: device,
        enrollmentFingerprint: "d".repeat(64),
        definitionSha256: f.snapshot.legacy.definitionSha256,
      },
      backup.sha256,
    );
    await f.deps.verifyTarget(baseline);
    await f.deps.assertTargetUnchanged(baseline, f.stage);
    f.deps.assertUnchanged(f.snapshot, original);
    f.deps.stop("legacy", f.snapshot, original);
    expect(native.exec).toHaveBeenLastCalledWith(
      "/usr/bin/systemctl",
      ["--user", "--no-pager", "stop", "--", unit],
      expect.anything(),
    );
    f.stopped();
    f.deps.assertStopped(f.snapshot);
    f.deps.replace(original, f.trial);
    expect(readFileSync(f.fragment)).toEqual(f.trial);
    f.deps.replace(original, f.trial);
    f.deps.start();
    expect(native.exec).toHaveBeenLastCalledWith(
      "/usr/bin/systemctl",
      ["--user", "--no-pager", "start", "--", unit],
      expect.anything(),
    );
    f.runningTrial();
    await f.deps.confirm("trial", f.snapshot);
    expect(native.journal).toHaveBeenCalledWith(
      "/usr/bin/journalctl",
      expect.arrayContaining(["_SYSTEMD_INVOCATION_ID=" + "f".repeat(32), "_PID=456", "_UID=1000"]),
      expect.anything(),
    );
    f.deps.stop("trial", f.snapshot, f.trial);
    f.stopped();
    f.deps.replace(f.trial, original);
    expect(readFileSync(f.fragment)).toEqual(original);
  },
);

test.skipIf(process.platform !== "linux")(
  "native adapter refuses changed stage, enrollment, service invocation and competing system unit",
  async () => {
    const f = fixture();
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Missing selected definition",
    );
    await f.deps.verifyTarget(baseline);
    native.inspectStage.mockResolvedValueOnce({
      ...baseline,
      sha256: "0".repeat(64),
      runtimePath: f.stage,
    });
    await expect(f.deps.assertTargetUnchanged(baseline, f.stage)).rejects.toThrow(
      "Staged migration target changed",
    );
    f.deps.enrollment();
    native.enrollment.mockReturnValueOnce({ deviceId: device, fingerprint: "0".repeat(64) });
    expect(() => f.deps.enrollment()).toThrow("Migration enrollment changed");
    f.props.InvocationID = "0".repeat(32);
    expect(() => f.deps.stop("legacy", f.snapshot, original)).toThrow(
      "Legacy invocation changed before stop",
    );
    expect(() => f.deps.assertStopped(f.snapshot)).toThrow("Native service exit is uncertain");
    expect(native.exec).not.toHaveBeenCalled();
    f.stopped();
    writeFileSync(f.fragment, "foreign definition");
    expect(() => f.deps.replace(original, f.trial)).toThrow("Native service definition changed");
    expect(() => f.deps.start()).toThrow("Unrecognized native service definition");
    writeFileSync(f.fragment, f.trial);
    f.opposite.LoadState = "loaded";
    expect(() => f.deps.start()).toThrow("A system agent service exists");
    expect(native.exec).not.toHaveBeenCalled();
    f.runningTrial();
    f.evidence.readProcess.mockReturnValueOnce({
      uid: 999,
      executable: oldNode,
      membership: "wrong",
      argv: [],
    });
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Trial service process identity mismatch",
    );
    f.stopped();
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Native service stopped before readiness",
    );
  },
);

test("journal proof requires exact current invocation, process, user and ready message", () => {
  const current = { pid: 456, id: "f".repeat(32), group: "/fixture" };
  const ready = {
    _SYSTEMD_USER_UNIT: unit,
    _SYSTEMD_INVOCATION_ID: current.id,
    _PID: "456",
    _UID: "1000",
    MESSAGE: "Supervisor: ready",
  };
  for (const change of [
    { _SYSTEMD_USER_UNIT: "other" },
    { _SYSTEMD_INVOCATION_ID: "old" },
    { _PID: "123" },
    { _UID: "999" },
    { MESSAGE: "Supervisor: connecting" },
  ]) {
    native.journal.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify({ ...ready, ...change }),
      stderr: "",
    });
    expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  }
  native.journal.mockReturnValueOnce({ status: 1, stdout: "", stderr: "" });
  expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  native.journal.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
  expect(journalReady(unit, current, 1000, "trial", device)).toBe(false);
  native.journal.mockReturnValueOnce({ status: 1, stdout: "", stderr: "permission refused" });
  expect(() => journalReady(unit, current, 1000, "trial", device)).toThrow(
    "Native journal query failed",
  );
  native.journal.mockReturnValueOnce({ error: Error("timeout") });
  expect(() => journalReady(unit, current, 1000, "trial", device)).toThrow("timeout");
  native.journal.mockReturnValueOnce({
    status: 0,
    stdout: JSON.stringify({ ...ready, MESSAGE: "Agent connected: " + device }),
    stderr: "",
  });
  expect(journalReady(unit, current, 1000, "legacy", device)).toBe(true);
});

test.skipIf(process.platform !== "linux")(
  "reconstructed fallback is independently verified and the legacy ready message must identify its exact current process",
  async () => {
    const f = fixture(true);
    const retained = await f.deps.verifyBackup(f.snapshot);
    expect(f.verify).toHaveBeenCalledWith(
      join(f.backup, "package", "release.tgz"),
      "1".repeat(64),
      "2".repeat(40),
    );
    await f.deps.verifyOriginal(f.snapshot, retained.sha256);
    expect(native.verifyAttestation).toHaveBeenCalledWith(
      join(f.backup, "package", "release.tgz"),
      "1".repeat(64),
      "2".repeat(40),
      { fixture: "attestation" },
      expect.any(Function),
    );
    native.verifyReconstructed.mockReturnValueOnce({ ...retained, sha256: "0".repeat(64) });
    await expect(f.deps.verifyOriginal(f.snapshot, retained.sha256)).rejects.toThrow(
      "Reconstructed fallback changed",
    );
    await f.deps.verifyTarget(baseline);
    const fallback = f.deps.reconstructedFallback!();
    expect(fallback.node).toBe(f.node);
    f.stopped();
    f.deps.replace(original, fallback.definition);
    f.deps.start();
    f.runningTrial();
    const legacyEntry = join(
      f.backup,
      "package",
      "node_modules",
      "ssh-mcp-pro",
      "dist",
      "agent-bin.js",
    );
    const processInfo = {
      uid: 1000,
      executable: f.node,
      membership: "0::" + f.group,
      argv: [f.node, legacyEntry, "run"],
    };
    for (const change of [
      { uid: 999 },
      { executable: oldNode },
      { membership: "wrong" },
      { argv: [] },
    ]) {
      f.evidence.readProcess.mockReturnValueOnce({ ...processInfo, ...change });
      await expect(f.deps.confirm("legacy", f.snapshot)).rejects.toThrow(
        "Reconstructed legacy process identity mismatch",
      );
    }
    f.evidence.readProcess.mockReturnValue(processInfo);
    native.journal.mockReturnValue({
      status: 0,
      stderr: "",
      stdout: JSON.stringify({
        _SYSTEMD_USER_UNIT: unit,
        _SYSTEMD_INVOCATION_ID: f.props.InvocationID,
        _PID: "456",
        _UID: "1000",
        MESSAGE: "Agent connected: " + device,
      }),
    });
    await f.deps.confirm("legacy", f.snapshot);
    expect(native.configSelection).toHaveBeenCalledWith(456, f.config);
    expect(native.verifySource).not.toHaveBeenCalled();
  },
);

test.skipIf(process.platform !== "linux")(
  "readiness cannot be confirmed on an old invocation, foreign group, dirty unit, or incomplete startup",
  async () => {
    const f = fixture();
    await f.deps.verifyTarget(baseline);
    f.stopped();
    f.deps.replace(original, f.trial);
    f.runningTrial();
    const valid = { ...f.props };
    for (const change of [
      { MainPID: "NaN" },
      { MainPID: "0" },
      { InvocationID: "bad" },
      { InvocationID: f.snapshot.invocationId },
      { ControlGroup: "/foreign" },
      { NeedDaemonReload: "yes" },
    ]) {
      Object.assign(f.props, valid, change);
      await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
        "Fresh native service invocation is not ready",
      );
    }
    for (const change of [
      { UnitFileState: "disabled" },
      { DropInPaths: "/foreign.conf" },
      { FragmentPath: "/foreign.service" },
    ]) {
      Object.assign(f.props, valid, change);
      await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
        "Native service configuration changed",
      );
    }
    Object.assign(f.props, valid, { ActiveState: "activating" });
    await expect(f.deps.confirm("trial", f.snapshot)).rejects.toThrow(
      "Native service readiness was not confirmed",
    );
    expect(native.delay).toHaveBeenCalledTimes(120);
    expect(native.exec).not.toHaveBeenCalled();
  },
);

test.skipIf(process.platform !== "linux")(
  "migration refuses existing durable state, changed stage path or a definition changed during replacement",
  async () => {
    const f = fixture();
    mkdirSync(join(dirname(f.config), "migration"), { mode: 0o700 });
    expect(() => f.deps.assertFresh()).toThrow(/existing migration/i);
    rmdirSync(join(dirname(f.config), "migration"));
    mkdirSync(join(dirname(f.config), "updates", "supervisor"), { mode: 0o700 });
    expect(() => f.deps.assertFresh()).toThrow(/existing migration/i);
    await f.deps.verifyTarget(baseline);
    for (const change of [{ sourceSha: "0".repeat(40) }, { runtimePath: "foreign" }]) {
      native.inspectStage.mockResolvedValueOnce({ ...baseline, runtimePath: f.stage, ...change });
      await expect(f.deps.assertTargetUnchanged(baseline, f.stage)).rejects.toThrow(
        "Staged migration target changed",
      );
    }
    f.stopped();
    f.evidence.readDefinition
      .mockReturnValueOnce(original)
      .mockReturnValueOnce(Buffer.from("changed during replace"));
    expect(() => f.deps.replace(original, f.trial)).toThrow("Native service definition changed");
    expect(readFileSync(f.fragment)).toEqual(original);
    f.deps.stop("legacy", f.snapshot, original);
    expect(native.exec).not.toHaveBeenCalled();
  },
);
