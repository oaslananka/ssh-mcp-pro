import { expect, test, vi } from "vitest";
import {
  assertNoExternalWindowsAgents,
  classifyWindowsAgentProcess,
  isOpsDesktopRuntime,
  type WindowsProcessEvidence,
} from "../../src/remote/agent-windows-process-scan.js";

test("classifies known names, generic runtime and opaque launchers without interpreting commands", () => {
  for (const [name, line] of [
    ["ssh-mcp-pro-agent.exe", null],
    ["node.exe", '"C:\\Program Files\\nodejs\\node.exe" "C:\\Agent\\AGENT-BIN.JS" run'],
    ["cmd.exe", 'cmd /d /c "C:\\npm\\ssh-mcp-pro-agent.cmd" run'],
    ["node.exe", "node npm-cli.js exec ssh-mcp-pro@1.19.3 remote"],
    ["node.exe", 'node npm-cli.js exec "ssh-mcp-pro" remote'],
  ] as const)
    expect(classifyWindowsAgentProcess(name, line)).toBe("known");
  for (const [name, line] of [
    ["node.exe", 'node "C:\\unrelated\\agent.mjs" run'],
    ["powershell.exe", "powershell -NoProfile -EncodedCommand YQBiAA=="],
    ["pwsh.exe", 'pwsh "-ec" YQBiAA=='],
    ["pwsh.exe", "pwsh --encodedcommand YQBiAA=="],
    ["powershell.exe", "powershell /e YQBiAA=="],
    ["node.exe", null],
    ["cmd.exe", ""],
  ] as const)
    expect(classifyWindowsAgentProcess(name, line)).toBe("ambiguous");
  expect(classifyWindowsAgentProcess("node.exe", "node C:\\repo\\build.js")).toBe("none");
  expect(classifyWindowsAgentProcess("powershell.exe", "powershell -NoProfile")).toBe("none");
  expect(classifyWindowsAgentProcess("explorer.exe", null)).toBe("none");
});

function fixture() {
  const identity = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
    session: { sessionId: 2, authenticationId: "a".repeat(16), userSid: "S-1-5-21-100" },
  };
  const evidence: WindowsProcessEvidence = {
    identity: vi.fn(() => identity),
    scan: vi.fn(() => []),
  };
  return { identity, evidence };
}

test("requires fresh native ownership before and after the scan, refusing all same-owner or unresolved candidates", () => {
  const f = fixture();
  assertNoExternalWindowsAgents(f.evidence);
  expect(f.evidence.identity).toHaveBeenCalledTimes(2);
  expect(f.evidence.scan).toHaveBeenCalledWith(f.identity.session.userSid);
  for (const item of [
    { pid: 123, kind: "known", owner: "same" },
    { pid: 124, kind: "ambiguous", owner: "same" },
    { pid: 125, kind: "ambiguous", owner: "unknown" },
  ]) {
    vi.mocked(f.evidence.scan).mockReturnValueOnce([item]);
    expect(() => assertNoExternalWindowsAgents(f.evidence)).toThrow(/PID 12[345]/);
  }
  vi.mocked(f.evidence.scan).mockReturnValueOnce([{ pid: 126, kind: "known", owner: "other" }]);
  assertNoExternalWindowsAgents(f.evidence);
});

test("rejects malformed or incomplete scan results and changed native identity", () => {
  const f = fixture();
  for (const output of [
    null,
    {},
    [{ pid: 0, kind: "known", owner: "same" }],
    [{ pid: 10, kind: "unknown", owner: "same" }],
    [{ pid: 10, kind: "known", owner: "same", commandLine: "secret" }],
  ]) {
    vi.mocked(f.evidence.scan).mockReturnValueOnce(output);
    expect(() => assertNoExternalWindowsAgents(f.evidence)).toThrow(/process scan/i);
  }
  vi.mocked(f.evidence.identity).mockReturnValueOnce({ ...f.identity, session: undefined });
  expect(() => assertNoExternalWindowsAgents(f.evidence)).toThrow(/session/i);
  vi.mocked(f.evidence.identity)
    .mockReturnValueOnce(f.identity)
    .mockReturnValueOnce({ ...f.identity, jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32) });
  expect(() => assertNoExternalWindowsAgents(f.evidence)).toThrow(/identity changed/i);
});

test("only recognizes the exact separate Ops desktop runtime for the same user", () => {
  const local = String.raw`C:\Users\Test User\AppData\Local`;
  const executablePath = local + String.raw`\ops-node\runtime\v26.13.0\node.exe`;
  const commandLine = '"' + executablePath + '" "' + local + String.raw`\ops-node\agent.mjs" run`;
  const row = { owner: "same", name: "node.exe", commandLine, executablePath };
  expect(isOpsDesktopRuntime(row, local)).toBe(true);
  for (const invalid of [
    { owner: "unknown" },
    { executablePath: null },
    { executablePath: "node.exe" },
    { commandLine: null },
    { commandLine: commandLine + " --offline" },
    { commandLine: commandLine.replace("agent.mjs", "agent-bin.js") },
  ]) {
    expect(isOpsDesktopRuntime({ ...row, ...invalid }, local)).toBe(false);
  }
  expect(isOpsDesktopRuntime(row, local + "2")).toBe(false);
  expect(classifyWindowsAgentProcess("node.exe", commandLine)).toBe("ambiguous");
});
