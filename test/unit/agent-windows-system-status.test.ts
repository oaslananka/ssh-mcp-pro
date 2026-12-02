import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentExecutor } from "../../src/remote/agent-executor.js";
import { generateEd25519PemKeyPair, verifyEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import type { ActionRequestEnvelope } from "../../src/remote/types.js";

const native = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../../src/remote/agent-command-runner.js", async (original) => ({
  ...(await original<typeof import("../../src/remote/agent-command-runner.js")>()),
  runCommand: native.run,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  native.run.mockReset();
});
afterEach(() => Object.defineProperty(process, "platform", platform));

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

test("uses only Windows PowerShell system modules and queries OS once, keeping signed output and bounds", async () => {
  const key = generateEd25519PemKeyPair();
  const policy = createAgentPolicy("read-only");
  const executor = new AgentExecutor(policy, key.privateKeyPem);
  const stdout = JSON.stringify({
    CsName: "fixture",
    OsName: "Microsoft Windows Server",
    OsVersion: "10.0.20348",
    CsTotalPhysicalMemory: 8589934592,
  });
  native.run.mockResolvedValue({ exitCode: 0, stdout, stderr: "", truncated: false });
  try {
    const result = await executor.execute(request());
    expect(native.run).toHaveBeenCalledTimes(1);
    const [binary, args, options] = native.run.mock.calls[0]!;
    expect(binary).toBe("powershell.exe");
    expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    expect(args[4]).toContain("$env:PSModulePath=$PSHOME+'\\Modules'");
    expect(args[4]).toContain("$PSModuleAutoLoadingPreference='None'");
    expect(args[4]).toContain("CimCmdlets.psd1");
    expect(args[4]).toContain("Microsoft.PowerShell.Utility.psd1");
    expect(args[4].match(/Get-CimInstance Win32_OperatingSystem/gu)).toHaveLength(1);
    expect(args[4]).toContain("Win32_ComputerSystem");
    expect(options).toEqual({ timeoutSeconds: 30, maxOutputBytes: policy.maxOutputBytes });
    expect(result).toMatchObject({ status: "ok", exit_code: 0, stdout });
    expect(verifyEnvelope(result as unknown as Record<string, unknown>, key.publicKeyPem)).toBe(
      true,
    );
  } finally {
    executor.dispose();
  }
});
