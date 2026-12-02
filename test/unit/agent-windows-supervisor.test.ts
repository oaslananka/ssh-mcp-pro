import { expect, test, vi } from "vitest";
import {
  buildWindowsTaskHost,
  inspectWindowsRecoveryAction,
  runWindowsSupervisor,
  watchWindowsStop,
} from "../../src/remote/agent-windows-supervisor.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const args = ["agt_fixture", "1.20.0", "a".repeat(64), "b".repeat(40)];
test("builds a native task action with exact arguments and a dedicated job owner", () => {
  const action = buildWindowsTaskHost(
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Owner's files\\dist\\agent-bin.js",
    args,
    "C:\\Windows",
  );
  expect(action.execute).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const encoded = action.arguments.split(" ").at(-1)!;
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  expect(script).toContain("[SshMcpNativeJob]::EnterHost");
  expect(script).toContain("'C:\\Owner''s files\\dist\\agent-bin.js'");
  expect(script).toContain("'supervise-windows'");
  expect(script).toContain("'agt_fixture'");
  expect(script).not.toContain("Invoke-Expression");
  expect(action.arguments.length).toBeLessThan(30000);
});
test("rejects unexpected executable paths or options before building the task", () => {
  for (const [node, entry, argv] of [
    ["ſ:\\node.exe", "C:\\dist\\agent-bin.js", args],
    ["C:\\bad%path\\node.exe", "C:\\dist\\agent-bin.js", args],
    ["node.exe", "C:\\dist\\agent-bin.js", args],
    ["C:\\node.exe", "C:\\dist\\other.js", args],
    ["C:\\node.exe", "C:\\dist\\agent-bin.js", [...args, "--force"]],
  ] as const)
    expect(() => buildWindowsTaskHost(node, entry, argv, "C:\\Windows")).toThrow();
});
test("binds a local graceful shutdown request to the native job and selected enrollment", async () => {
  const { containment } = recoveryFixture();
  const stop = vi.fn();
  const run = vi.fn(async (options) => {
    expect(options.signal.aborted).toBe(false);
    expect(options.containment).toBe(containment);
  });
  await runWindowsSupervisor([...args, "--offline"], {
    createContainment: () => containment,
    jobName: () => "Local\\ssh-mcp-pro-" + "a".repeat(32),
    configPath: () => "fixture/agent.json",
    assertPrivate: vi.fn(),
    watchStop: vi.fn(() => stop),
    run,
    report: vi.fn(),
    consumeRecovery: vi.fn(() => undefined),
    publishState: vi.fn(),
  });
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: args[0], verification: { mode: "offline" } }),
  );
  expect(stop).toHaveBeenCalledTimes(1);
});
test("stop watcher ignores other requests and accepts only its empty regular marker", async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "ssh-windows-stop-"));
  const controller = new AbortController();
  const request = join(dir, "own.request");
  const stop = watchWindowsStop(request, controller);
  try {
    writeFileSync(join(dir, "other.request"), "");
    await vi.advanceTimersByTimeAsync(500);
    expect(controller.signal.aborted).toBe(false);
    writeFileSync(request, "not a stop marker");
    await vi.advanceTimersByTimeAsync(500);
    expect(controller.signal.aborted).toBe(false);
    writeFileSync(request, "");
    await vi.advanceTimersByTimeAsync(500);
    expect(controller.signal.aborted).toBe(true);
  } finally {
    stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

function recoveryFixture() {
  const current = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
    session: { sessionId: 2, authenticationId: "a".repeat(16), userSid: "S-1-5-21-100" },
    logonProof: { ciphertext: "b".repeat(64), digest: "c".repeat(64) },
  };
  const containment = {
    assertIdle: vi.fn(),
    assertRelease: vi.fn(),
    leaseIdentity: vi.fn(() => current),
    assertRecoveryOwnership: vi.fn((_previous: unknown, scan: () => void) => {
      scan();
      return current;
    }),
  };
  const stop = vi.fn();
  const run = vi.fn(async (_options: unknown) => {});
  const deps = {
    createContainment: vi.fn(() => containment),
    jobName: () => current.jobName,
    configPath: () => "fixture/agent.json",
    assertPrivate: vi.fn(),
    watchStop: vi.fn(() => stop),
    run,
    report: vi.fn(),
    consumeRecovery: vi.fn(() => undefined),
    publishState: vi.fn(),
    assertNoOtherAgents: vi.fn(),
  };
  return { current, containment, stop, run, deps };
}
const recoveryId = "12345678-1234-4234-8234-123456789abc";
test("internal Windows recovery requires the exact lease UUID and routes through native exclusion", async () => {
  const f = recoveryFixture();
  await runWindowsSupervisor([...args, "--offline", "--recover-lease=" + recoveryId], f.deps);
  const options = f.run.mock.calls[0]![0] as {
    recovery: { expectedId: string; proveOwnership(previous: unknown): unknown };
  };
  expect(options.recovery.expectedId).toBe(recoveryId);
  const previous = { ...f.current, jobName: "Local\\ssh-mcp-pro-" + "d".repeat(32) };
  expect(options.recovery.proveOwnership(previous)).toEqual(f.current);
  expect(f.containment.assertRecoveryOwnership).toHaveBeenCalledWith(
    previous,
    expect.any(Function),
  );
  expect(f.deps.assertNoOtherAgents).toHaveBeenCalledTimes(1);
  f.deps.assertNoOtherAgents.mockImplementationOnce(() => {
    throw Error("external agent");
  });
  expect(() => options.recovery.proveOwnership(previous)).toThrow("external agent");
  expect(f.stop).toHaveBeenCalledTimes(1);
});
test("normal task action cannot embed recovery confirmation and invalid confirmation fails before native checks", async () => {
  const f = recoveryFixture();
  for (const invalid of ["all", recoveryId + "\n", recoveryId.toUpperCase()]) {
    await expect(
      runWindowsSupervisor([...args, "--recover-lease=" + invalid], f.deps),
    ).rejects.toThrow(/usage/i);
  }
  expect(f.deps.createContainment).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(() =>
    buildWindowsTaskHost(
      "C:\\node.exe",
      "C:\\dist\\agent-bin.js",
      [...args, "--recover-lease=" + recoveryId],
      "C:\\Windows",
    ),
  ).toThrow(/usage/i);
});
test("ordinary Windows supervisor does not implicitly recover a lease", async () => {
  const f = recoveryFixture();
  await runWindowsSupervisor(args, f.deps);
  expect(f.run.mock.calls[0]![0]).not.toHaveProperty("recovery");
  expect(f.containment.assertRecoveryOwnership).not.toHaveBeenCalled();
  expect(f.deps.assertNoOtherAgents).not.toHaveBeenCalled();
});

test("owner authorization is consumed only after establishing the native host", async () => {
  const f = recoveryFixture();
  const consumeRecovery = vi.fn(() => recoveryId);
  await runWindowsSupervisor(args, { ...f.deps, consumeRecovery });
  expect(f.deps.createContainment).toHaveBeenCalledBefore(consumeRecovery);
  expect(consumeRecovery).toHaveBeenCalledWith("fixture/agent.json", args[0]);
  expect(f.run.mock.calls[0]![0]).toMatchObject({ recovery: { expectedId: recoveryId } });
  await expect(
    runWindowsSupervisor([...args, "--recover-lease=" + recoveryId], {
      ...f.deps,
      consumeRecovery,
    }),
  ).rejects.toThrow(/conflicting recovery/i);
});

test("recognizes only the exact generated native task action for recovery", () => {
  const config = "C:\\Owner's files\\agent.json";
  const entry = "C:\\Owner's files\\updates\\agent.mjs";
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const root = "C:\\Windows";
  const action = buildWindowsTaskHost(node, entry, args, root, config);
  expect(inspectWindowsRecoveryAction(action, config, args[0]!, root)).toEqual({
    node,
    entry,
    baseline: { kind: "staged", version: args[1], sha256: args[2], sourceSha: args[3] },
  });
  const altered = Buffer.from(action.arguments.split(" ").at(-1)!, "base64")
    .toString("utf16le")
    .replace("exit $LASTEXITCODE", "exit 0");
  for (const candidate of [
    { ...action, arguments: action.arguments.slice(0, -1) },
    {
      ...action,
      arguments:
        "-NoLogo -NoProfile -NonInteractive -EncodedCommand " +
        Buffer.from(altered, "utf16le").toString("base64"),
    },
    { ...action, execute: "C:\\untrusted\\powershell.exe" },
    buildWindowsTaskHost(node, entry, [...args, "--offline"], root, config),
  ])
    expect(() => inspectWindowsRecoveryAction(candidate, config, args[0]!, root)).toThrow(
      /definition/i,
    );
  expect(() => inspectWindowsRecoveryAction(action, config, "other-device", root)).toThrow(
    /definition/i,
  );
  expect(() =>
    inspectWindowsRecoveryAction(action, "C:\\other\\agent.json", args[0]!, root),
  ).toThrow(/definition/i);
});

test("invalid native host or private enrollment is rejected before any recovery request is consumed", async () => {
  const f = recoveryFixture();
  const consumeRecovery = vi.fn(() => recoveryId);
  for (const job of [undefined, "Local\\foreign"]) {
    await expect(
      runWindowsSupervisor(args, { ...f.deps, jobName: () => job, consumeRecovery }),
    ).rejects.toThrow(/job identity/i);
  }
  expect(consumeRecovery).not.toHaveBeenCalled();
  f.deps.assertPrivate.mockImplementationOnce(() => {
    throw Error("private enrollment required");
  });
  await expect(runWindowsSupervisor(args, { ...f.deps, consumeRecovery })).rejects.toThrow(
    "private enrollment required",
  );
  expect(consumeRecovery).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});
test("native supervisor publishes only states belonging to its exact enrollment and stops watching on failure", async () => {
  const f = recoveryFixture();
  const publishState = vi.fn();
  const run = vi.fn(
    async (
      options: Parameters<NonNullable<Parameters<typeof runWindowsSupervisor>[1]>["run"]>[0],
    ) => {
      options.report("connecting");
      options.report("ready");
      throw Error("supervisor failure");
    },
  );
  await expect(runWindowsSupervisor(args, { ...f.deps, publishState, run })).rejects.toThrow(
    "supervisor failure",
  );
  for (const phase of ["connecting", "ready"]) {
    expect(publishState).toHaveBeenCalledWith("fixture/agent.json", {
      schema: 1,
      deviceId: args[0],
      baseline: { kind: "staged", version: args[1], sha256: args[2], sourceSha: args[3] },
      jobName: f.current.jobName,
      pid: process.pid,
      hostPid: process.ppid,
      phase,
    });
  }
  expect(f.stop).toHaveBeenCalledTimes(1);
});
test("owner recovery parser refuses non-generated, oversized, and legacy task actions", () => {
  const root = "C:\\Windows",
    config = "C:\\fixture\\agent.json",
    node = "C:\\fixture\\node.exe";
  const original = buildWindowsTaskHost(node, "C:\\fixture\\agent.mjs", args, root, config);
  for (const candidate of [
    { ...original, arguments: "-EncodedCommand fixture" },
    { ...original, arguments: original.arguments + "x".repeat(30001) },
    buildWindowsTaskHost(node, "C:\\fixture\\agent-bin.js", args, root, config),
    {
      ...original,
      arguments:
        "-NoLogo -NoProfile -NonInteractive -EncodedCommand " +
        Buffer.from("no command", "utf16le").toString("base64"),
    },
  ]) {
    expect(() => inspectWindowsRecoveryAction(candidate, config, args[0]!, root)).toThrow(
      /definition/i,
    );
  }
});
