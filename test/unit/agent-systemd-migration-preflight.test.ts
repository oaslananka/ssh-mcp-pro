import { expect, test, vi } from "vitest";
import {
  captureSystemdLegacy,
  type SystemdLegacyEvidence,
} from "../../src/remote/agent-systemd-migration-preflight.js";
import { createHash } from "node:crypto";

const unit = "ssh-mcp-pro-agent.service";
const fragment = "/home/fixture/.config/systemd/user/" + unit;
const node = "/opt/node/bin/node";
const agent = "/opt/node/bin/ssh-mcp-pro-agent";
const group = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit;
const definition = Buffer.from(
  '[Service]\nType=simple\nExecStart="' +
    node +
    '" "' +
    agent +
    '" run\nRestart=always\n[Install]\nWantedBy=default.target\n',
);
function fixture() {
  const props = {
    Id: unit,
    LoadState: "loaded",
    ActiveState: "active",
    SubState: "running",
    Type: "simple",
    FragmentPath: fragment,
    DropInPaths: "",
    UnitFileState: "enabled",
    NeedDaemonReload: "no",
    MainPID: "123",
    InvocationID: "a".repeat(32),
    ControlGroup: group,
    KillMode: "control-group",
    Delegate: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
  };
  const opposite = { LoadState: "not-found", ActiveState: "inactive" };
  const evidence: SystemdLegacyEvidence = {
    show: vi.fn((scope) =>
      Object.entries(scope === "user" ? props : opposite)
        .map(([k, v]) => k + "=" + v)
        .join("\n"),
    ),
    readDefinition: vi.fn(() => definition),
    readProcess: vi.fn(() => ({
      argv: [node, agent, "run"],
      executable: node,
      membership: "0::" + group,
      uid: 1000,
    })),
    readGroup: vi.fn(() => [123]),
    resolveExecutable: vi.fn((path) =>
      path === agent ? "/opt/node/lib/node_modules/ssh-mcp-pro/dist/agent-bin.js" : node,
    ),
    uid: 1000,
    expectedFragment: fragment,
    assertPrivateEnrollment: vi.fn(),
  };
  return { props, opposite, evidence };
}
test("captures exact loaded service bytes, enablement and native runtime identity without mutation", () => {
  const f = fixture();
  const result = captureSystemdLegacy(f.evidence);
  expect(result).toMatchObject({
    legacy: {
      platform: "systemd-user",
      definition: definition.toString("base64"),
      definitionSha256: createHash("sha256").update(definition).digest("hex"),
      enabled: true,
    },
    invocationId: "a".repeat(32),
    mainPid: 123,
    controlGroup: group,
    executable: node,
    agentEntry: "/opt/node/lib/node_modules/ssh-mcp-pro/dist/agent-bin.js",
  });
  expect(f.evidence.show).toHaveBeenCalledWith("user");
  expect(f.evidence.show).toHaveBeenCalledWith("system");
  expect(f.evidence.assertPrivateEnrollment).toHaveBeenCalledTimes(1);
});
test("rejects ambiguous, changed or customized units before accepting a snapshot", () => {
  for (const change of [
    { DropInPaths: "/other.conf" },
    { NeedDaemonReload: "yes" },
    { FragmentPath: "/other.service" },
    { KillMode: "process" },
    { Delegate: "yes" },
    { ActiveState: "inactive" },
    { UnitFileState: "masked" },
    { MainPID: "0" },
    { ControlGroup: "/other.service" },
  ]) {
    const f = fixture();
    Object.assign(f.props, change);
    expect(() => captureSystemdLegacy(f.evidence)).toThrow();
  }
});
test("rejects conflicting system service or additional processes", () => {
  const f = fixture();
  f.opposite.LoadState = "loaded";
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/system.*service/i);
  f.opposite.LoadState = "not-found";
  vi.mocked(f.evidence.readGroup).mockReturnValue([123, 456]);
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/remaining|additional/i);
});
test("rejects changed service invocation and mismatched process identity", () => {
  const f = fixture();
  vi.mocked(f.evidence.readProcess).mockReturnValue({
    argv: [node, agent, "other"],
    executable: node,
    membership: "0::" + group,
    uid: 1000,
  });
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/legacy.*process/i);
  vi.mocked(f.evidence.readProcess).mockReturnValue({
    argv: [node, agent, "run"],
    executable: node,
    membership: "0::" + group,
    uid: 1000,
  });
  let reads = 0;
  vi.mocked(f.evidence.show).mockImplementation((scope) => {
    if (scope === "user" && ++reads === 2) f.props.InvocationID = "b".repeat(32);
    return Object.entries(scope === "user" ? f.props : f.opposite)
      .map(([k, v]) => k + "=" + v)
      .join("\n");
  });
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/changed/i);
});
test("rejects unsupported service syntax, and never silently changes enrollment permissions", () => {
  const f = fixture();
  vi.mocked(f.evidence.readDefinition).mockReturnValue(
    Buffer.concat([definition, Buffer.from("ExecStartPre=/bin/true\n")]),
  );
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/definition/i);
  vi.mocked(f.evidence.readDefinition).mockReturnValue(definition);
  vi.mocked(f.evidence.assertPrivateEnrollment).mockImplementation(() => {
    throw Error("Enrollment directory must be private");
  });
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/private/i);
});

test("does not accept a definition that changed during inspection", () => {
  const f = fixture();
  vi.mocked(f.evidence.readDefinition)
    .mockReturnValueOnce(definition)
    .mockReturnValueOnce(Buffer.concat([definition, Buffer.from("# changed\n")]));
  expect(() => captureSystemdLegacy(f.evidence)).toThrow(/definition changed/i);
});
