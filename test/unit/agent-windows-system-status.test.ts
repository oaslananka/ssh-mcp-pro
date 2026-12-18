import os from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentExecutor } from "../../src/remote/agent-executor.js";
import { generateEd25519PemKeyPair, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { ActionRequestEnvelope } from "../../src/remote/types.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs: vi.fn(async () => ({ blocks: 10, bsize: 4096, bavail: 3 })),
}));
const native = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../../src/remote/agent-command-runner.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-command-runner.js")>()),
  runCommand: native.run,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  native.run.mockReset();
  native.run.mockRejectedValue(new Error("System status must not launch a shell"));
  vi.spyOn(os, "uptime").mockReturnValue(120.9);
  vi.spyOn(os, "homedir").mockReturnValue("C:\\Users\\fixture");
  const cpu = (idle: number, user: number) => [
    { model: "fixture", speed: 1000, times: { idle, user, sys: 0, nice: 0, irq: 0 } },
  ];
  vi.spyOn(os, "cpus").mockReturnValueOnce(cpu(10, 10)).mockReturnValue(cpu(85, 35));
  vi.spyOn(os, "hostname").mockReturnValue("fixture");
  vi.spyOn(os, "type").mockReturnValue("Windows_NT");
  vi.spyOn(os, "release").mockReturnValue("10.0.20348");
  vi.spyOn(os, "totalmem").mockReturnValue(8589934592);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
});

function request(): ActionRequestEnvelope {
  return {
    type: "action.request",
    action_id: "act_fixture_status",
    agent_id: "agt_fixture",
    user_id: "github:fixture",
    tool: "get_system_status",
    capability: "system.read",
    args: { timeout_seconds: 30 },
    policy_version: 1,
    issued_at: new Date().toISOString(),
    deadline: new Date(Date.now() + 30000).toISOString(),
    nonce: "fixture",
    signature: "",
  };
}

test("returns native Windows facts with the existing JSON fields and signed result without invoking a shell", async () => {
  const key = generateEd25519PemKeyPair();
  const executor = new AgentExecutor(createAgentPolicy("read-only"), key.privateKeyPem);
  try {
    const result = await executor.execute(request());
    expect(result).toMatchObject({ status: "ok", exit_code: 0, stderr: "", truncated: false });
    expect(JSON.parse(result.stdout!)).toEqual({
      CsName: "fixture",
      OsName: "Windows_NT",
      OsVersion: "10.0.20348",
      CsTotalPhysicalMemory: 8589934592,
      UptimeSeconds: 120,
      CpuUsagePercent: 25,
      HomeDrive: "C:\\",
      DiskTotalBytes: 40960,
      DiskAvailableBytes: 12288,
    });
    expect(native.run).not.toHaveBeenCalled();
    expect(verifyEnvelope(result as unknown as Record<string, unknown>, key.publicKeyPem)).toBe(
      true,
    );
  } finally {
    executor.dispose();
  }
});

test.each([0, 64])("retains the output limit of %i bytes", async (limit) => {
  const key = generateEd25519PemKeyPair();
  const executor = new AgentExecutor(
    { ...createAgentPolicy("read-only"), maxOutputBytes: limit },
    key.privateKeyPem,
  );
  try {
    const result = await executor.execute(request());
    expect(result).toMatchObject({ status: "ok", exit_code: 0, truncated: true, stderr: "" });
    expect(Buffer.byteLength(result.stdout!)).toBeLessThanOrEqual(limit);
    expect(native.run).not.toHaveBeenCalled();
  } finally {
    executor.dispose();
  }
});

test("retains capability checks before collecting native system facts", async () => {
  const key = generateEd25519PemKeyPair();
  const policy = createAgentPolicy("read-only");
  policy.capabilities["system.read"] = false;
  const executor = new AgentExecutor(policy, key.privateKeyPem);
  try {
    expect(await executor.execute(request())).toMatchObject({
      status: "error",
      error_code: "CAPABILITY_DENIED",
    });
    expect(os.hostname).not.toHaveBeenCalled();
    expect(os.totalmem).not.toHaveBeenCalled();
    expect(native.run).not.toHaveBeenCalled();
  } finally {
    executor.dispose();
  }
});
