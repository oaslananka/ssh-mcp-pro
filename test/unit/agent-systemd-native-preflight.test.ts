import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  backupSystemdMigration,
  inspectSystemdMigration,
  nativeSystemdLegacyEvidence,
  parseSystemdProperties,
} from "../../src/remote/agent-systemd-migration-preflight.js";
import {
  assertConfigSelection,
  secureExistingSystemdEnrollment,
} from "../../src/remote/agent-systemd-enrollment-repair.js";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { readSupervisorEnrollment } from "../../src/remote/agent-supervisor-enrollment.js";

const native = vi.hoisted(() => ({
  exec: vi.fn(),
  home: vi.fn(),
  readFile: vi.fn(),
  realpath: vi.fn(),
  lstat: vi.fn(),
  readdir: vi.fn(),
  read: vi.fn(),
  fstat: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: native.exec,
}));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: native.home,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: native.readFile,
    realpathSync: Object.assign(native.realpath, { native: actual.realpathSync.native }),
    lstatSync: native.lstat,
    readdirSync: native.readdir,
    readSync: native.read,
    fstatSync: native.fstat,
  };
});
const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
const roots: string[] = [];
const unit = "ssh-mcp-pro-agent.service";
const group = "/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit;
const proc = "/proc/123";
const cgroup = "/sys/fs/cgroup" + group;
const device = "agt_fixture";
const uid = process.getuid?.() ?? 1000;

beforeEach(() => {
  vi.resetAllMocks();
  native.readFile.mockImplementation(actual.readFileSync);
  native.realpath.mockImplementation(actual.realpathSync);
  native.lstat.mockImplementation(actual.lstatSync);
  native.readdir.mockImplementation(actual.readdirSync);
  native.read.mockImplementation(actual.readSync);
  native.fstat.mockImplementation(actual.fstatSync);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) actual.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = actual.mkdtempSync(join(actual.realpathSync(tmpdir()), "ssh-native-preflight-"));
  roots.push(root);
  const parent = join(root, ".sshautomator");
  const config = join(parent, "agent.json");
  const node = join(root, "bin", "node");
  const agent = join(root, "bin", "ssh-mcp-pro-agent");
  const pkg = join(root, "lib", "ssh-mcp-pro");
  const entry = join(pkg, "dist", "agent-bin.js");
  const fragment = join(root, ".config", "systemd", "user", unit);
  for (const dir of [parent, dirname(node), dirname(entry), dirname(fragment)])
    actual.mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  actual.writeFileSync(config, identity, { mode: 0o600 });
  actual.writeFileSync(node, "synthetic executable", { mode: 0o700 });
  actual.writeFileSync(entry, "synthetic agent", { mode: 0o600 });
  actual.writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "ssh-mcp-pro", version: "1.19.3" }),
    { mode: 0o600 },
  );
  actual.symlinkSync(entry, agent);
  const definition = Buffer.from(
    "# Installer fixture\n[Unit]\nDescription=Agent\n[Service]\nType=simple\n" +
      'ExecStart="' +
      node +
      '" "' +
      agent +
      '" run\nRestart=always\nWorkingDirectory=%h\n[Install]\nWantedBy=default.target\n',
  );
  actual.writeFileSync(fragment, definition, { mode: 0o600 });
  const props = {
    Id: unit,
    LoadState: "loaded",
    ActiveState: "active",
    SubState: "running",
    Type: "simple",
    FragmentPath: fragment,
    DropInPaths: "",
    UnitFileState: "disabled",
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
  let environment = "HOME=" + root + "\0";
  let command = [node, agent, "run", ""].join("\0");
  let nested = false;
  native.home.mockReturnValue(root);
  native.exec.mockImplementation((_path, args: string[]) => {
    expect(args[1]).toBe("show");
    return Object.entries(args[0] === "--user" ? props : opposite)
      .map(([k, v]) => k + "=" + v)
      .join("\n");
  });
  native.readFile.mockImplementation((path, options) => {
    if (path === proc + "/cmdline") return Buffer.from(command);
    if (path === proc + "/environ") return Buffer.from(environment);
    if (path === proc + "/cgroup") return "0::" + group + "\n";
    if (path === cgroup + "/cgroup.procs") return "123\n";
    return actual.readFileSync(path, options);
  });
  native.realpath.mockImplementation((path) =>
    path === proc + "/exe" ? node : actual.realpathSync(path),
  );
  native.lstat.mockImplementation((path, options) =>
    path === proc ? { uid } : actual.lstatSync(path, options),
  );
  native.readdir.mockImplementation((path, options) =>
    path === cgroup ? [{ isDirectory: () => nested }] : actual.readdirSync(path, options),
  );
  return {
    root,
    parent,
    config,
    node,
    agent,
    pkg,
    entry,
    fragment,
    identity,
    definition,
    props,
    opposite,
    setEnvironment: (value: string) => {
      environment = value;
    },
    setCommand: (value: string) => {
      command = value;
    },
    setNested: (value: boolean) => {
      nested = value;
    },
  };
}

test("rejects duplicate or missing native property keys rather than trusting ambiguous output", () => {
  for (const invalid of ["", "Id", "=value", "Id=one\nId=two"])
    expect(() => parseSystemdProperties(invalid)).toThrow(/native service evidence/i);
  expect(parseSystemdProperties("Id=fixture\nValue=a=b").get("Value")).toBe("a=b");
});

test.skipIf(process.platform !== "linux" || uid === 0)(
  "native preflight is read-only and retained backup is bound to the unchanged local enrollment",
  () => {
    const f = fixture();
    const summary = inspectSystemdMigration(f.config);
    expect(summary).toMatchObject({
      platform: "systemd-user",
      service: "loaded_and_running",
      enabled: false,
      legacyOwnership: "current_cgroup_only",
      migration: "not_performed",
    });
    expect(JSON.stringify(summary)).not.toContain(f.root);
    const binding = readSupervisorEnrollment(f.config);
    const result = backupSystemdMigration(f.config);
    expect(result).toMatchObject({
      deviceId: device,
      version: "1.19.3",
      legacyPackageBackup: "verified",
      migration: "not_performed",
    });
    expect(
      JSON.parse(actual.readFileSync(join(f.parent, "legacy-backup", "manifest.json"), "utf8")),
    ).toMatchObject({
      binding: {
        deviceId: device,
        enrollmentFingerprint: binding.fingerprint,
        definitionSha256: summary.definitionSha256,
      },
      sha256: result.sha256,
    });
    expect(actual.readFileSync(join(f.parent, "legacy-backup", "node"), "utf8")).toBe(
      "synthetic executable",
    );
    expect(actual.readFileSync(f.config, "utf8")).toBe(f.identity);
    expect(actual.readFileSync(f.fragment)).toEqual(f.definition);
    expect(
      native.exec.mock.calls.every(
        (call) => call[0] === "/usr/bin/systemctl" && call[1][1] === "show",
      ),
    ).toBe(true);
    expect(() => backupSystemdMigration(f.config)).toThrow(/existing legacy backup/i);
  },
);

test.skipIf(process.platform !== "linux" || uid === 0)(
  "native definition reads reject hardlinks, nonprivate writable files, empty and oversized content, and read races",
  () => {
    const f = fixture();
    const evidence = nativeSystemdLegacyEvidence(f.config);
    const observe = nativeSystemdLegacyEvidence(f.config, unit, true);
    expect(evidence.readDefinition(f.fragment)).toEqual(f.definition);
    actual.chmodSync(f.fragment, 0o664);
    expect(() => evidence.readDefinition(f.fragment)).toThrow(/owner controlled/i);
    expect(observe.readDefinition(f.fragment)).toEqual(f.definition);
    actual.chmodSync(f.fragment, 0o666);
    expect(() => observe.readDefinition(f.fragment)).toThrow(/owner controlled/i);
    actual.chmodSync(f.fragment, 0o600);
    const alias = join(f.root, "hardlink");
    actual.linkSync(f.fragment, alias);
    expect(() => evidence.readDefinition(f.fragment)).toThrow(/owner controlled/i);
    actual.unlinkSync(alias);
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(65537)]) {
      actual.writeFileSync(f.fragment, bytes);
      expect(() => evidence.readDefinition(f.fragment)).toThrow(/owner controlled/i);
    }
    actual.writeFileSync(f.fragment, f.definition);
    native.read.mockReturnValueOnce(0);
    expect(() => evidence.readDefinition(f.fragment)).toThrow(/changed during inspection/i);
    const target = join(f.root, "redirected-unit");
    actual.symlinkSync(f.fragment, target);
    expect(() => evidence.readDefinition(target)).toThrow();
  },
);

test.skipIf(process.platform !== "linux" || uid === 0)(
  "native runtime evidence refuses nested cgroups and writable or non-file executables",
  () => {
    const f = fixture();
    const evidence = nativeSystemdLegacyEvidence(f.config);
    expect(evidence.readProcess(123)).toEqual({
      argv: [f.node, f.agent, "run"],
      executable: f.node,
      membership: "0::" + group,
      uid,
    });
    f.setCommand([f.node, f.agent, "run"].join("\0"));
    expect(evidence.readProcess(123).argv).toEqual([f.node, f.agent, "run"]);
    expect(evidence.resolveExecutable(f.agent)).toBe(f.entry);
    expect(evidence.readGroup(group)).toEqual([123]);
    f.setNested(true);
    expect(() => evidence.readGroup(group)).toThrow(/nested legacy cgroup/i);
    expect(() => evidence.resolveExecutable(f.pkg)).toThrow(/owner controlled/i);
    actual.chmodSync(f.node, 0o777);
    expect(() => evidence.resolveExecutable(f.node)).toThrow(/owner controlled/i);
    actual.chmodSync(f.node, 0o775);
    expect(nativeSystemdLegacyEvidence(f.config, unit, true).resolveExecutable(f.node)).toBe(
      f.node,
    );
    expect(() => nativeSystemdLegacyEvidence(f.config, "bad\n.service")).toThrow(/unavailable/i);
    vi.spyOn(process, "getuid").mockReturnValue(0);
    expect(() => nativeSystemdLegacyEvidence(f.config)).toThrow(/unprivileged/i);
  },
);

test.skipIf(process.platform !== "linux" || uid === 0)(
  "enrollment permission repair requires the exact legacy process configuration and changes only the owner directory",
  () => {
    const f = fixture();
    actual.chmodSync(f.parent, 0o775);
    expect(() => inspectSystemdMigration(f.config)).toThrow(/private/i);
    const enrollment = readSupervisorEnrollment(f.config);
    f.setEnvironment("HOME=" + f.root + "\0SSHAUTOMATOR_AGENT_CONFIG=agent.json\0");
    expect(() => secureExistingSystemdEnrollment(f.config)).toThrow(/different enrollment/i);
    expect(actual.statSync(f.parent).mode & 0o777).toBe(0o775);
    f.setEnvironment("HOME=" + f.root + "\0SSHAUTOMATOR_AGENT_CONFIG=" + f.config + "\0");
    secureExistingSystemdEnrollment(f.config);
    expect(actual.statSync(f.parent).mode & 0o777).toBe(0o700);
    expect(actual.readFileSync(f.config, "utf8")).toBe(f.identity);
    expect(readSupervisorEnrollment(f.config)).toEqual(enrollment);
    for (const env of [
      "",
      "SSHAUTOMATOR_AGENT_CONFIG=" + f.config + "\0",
      "HOME=" + f.root + "\0SSHAUTOMATOR_AGENT_CONFIG=/foreign/agent.json\0",
    ]) {
      f.setEnvironment(env);
      expect(() => assertConfigSelection(123, f.config)).toThrow(/different enrollment/i);
    }
  },
);

test.skipIf(process.platform !== "linux" || uid === 0)(
  "backup retains evidence but refuses a changed service invocation after preservation",
  () => {
    const f = fixture();
    let shows = 0;
    const original = native.exec.getMockImplementation()!;
    native.exec.mockImplementation((path, args: string[]) => {
      if (args[0] === "--user" && ++shows === 3) f.props.InvocationID = "b".repeat(32);
      return original(path, args);
    });
    expect(() => backupSystemdMigration(f.config)).toThrow(/changed during package preservation/i);
    expect(actual.existsSync(join(f.parent, "legacy-backup", "manifest.json"))).toBe(true);
    expect(actual.readFileSync(f.config, "utf8")).toBe(f.identity);
    expect(actual.readFileSync(f.fragment)).toEqual(f.definition);
  },
);
