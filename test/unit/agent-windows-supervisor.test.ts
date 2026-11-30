import { expect, test, vi } from "vitest";
import {
  buildWindowsTaskHost,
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
  const containment = { assertIdle: vi.fn(), assertRelease: vi.fn() };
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
