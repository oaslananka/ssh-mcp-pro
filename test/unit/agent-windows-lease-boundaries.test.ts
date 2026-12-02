import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import {
  acquireSupervisorLease,
  recoverWindowsSupervisorLease,
  type NativeLeaseIdentity,
} from "../../src/remote/agent-supervisor-lease.js";

const boundary = vi.hoisted(() => ({ replace: vi.fn(), privatePaths: vi.fn() }));
vi.mock("../../src/remote/agent-windows-lease-replace-native.js", () => ({
  replaceWindowsLeaseFile: boundary.replace,
}));
vi.mock("../../src/remote/agent-supervisor-permissions.js", () => ({
  assertPrivateSupervisorPaths: boundary.privatePaths,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];
const enrollment = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
const old = {
  kind: "windows-job" as const,
  jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
  session: { sessionId: 1, authenticationId: "b".repeat(16), userSid: "S-1-5-21-100" },
  logonProof: { ciphertext: "c".repeat(64), digest: "d".repeat(64) },
};
const current = {
  ...old,
  jobName: "Local\\ssh-mcp-pro-" + "e".repeat(32),
  logonProof: { ciphertext: "f".repeat(64), digest: "0".repeat(64) },
};
beforeEach(() => {
  vi.resetAllMocks();
  boundary.replace.mockImplementation((dir: string, temporary: string) =>
    renameSync(temporary, join(dir, "supervisor.lock")),
  );
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(native: NativeLeaseIdentity = old) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-win-lease-boundary-"));
  roots.push(root);
  const marker = join(root, "supervisor.lock");
  const handle = acquireSupervisorLease(root, {
    deviceId: enrollment.deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    native,
  });
  const bytes = readFileSync(marker);
  const id = JSON.parse(bytes.toString()).id as string;
  const evidence = join(root, "supervisor-recovered-" + id + ".lock");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  return { root, marker, handle, bytes, id, evidence };
}
test("lease coordinator rejects inconsistent native identities before calling the replacement primitive", () => {
  const f = fixture();
  for (const next of [
    old,
    { ...current, session: undefined },
    { ...current, logonProof: undefined },
    { ...current, session: { ...current.session, sessionId: 2 } },
    {
      kind: "systemd" as const,
      scope: "user" as const,
      unit: "fixture.service",
      group: "/user.slice/fixture.service",
      invocation: "1".repeat(32),
    },
  ]) {
    expect(() => recoverWindowsSupervisorLease(f.root, enrollment, f.id, () => next)).toThrow(
      /identity does not match/i,
    );
  }
  expect(() => recoverWindowsSupervisorLease(f.root, enrollment, "other", () => current)).toThrow(
    /confirmation/i,
  );
  expect(readFileSync(f.marker)).toEqual(f.bytes);
  expect(boundary.replace).not.toHaveBeenCalled();
});
test("lease coordinator rejects unsealed prior records and preserves original evidence", () => {
  for (const native of [
    { ...old, session: undefined },
    { ...old, logonProof: undefined },
  ]) {
    const f = fixture(native);
    expect(() => recoverWindowsSupervisorLease(f.root, enrollment, f.id, () => current)).toThrow(
      /sealed/i,
    );
    expect(readFileSync(f.marker)).toEqual(f.bytes);
  }
  expect(boundary.replace).not.toHaveBeenCalled();
});
test("replacement coordinator leaves original marker and exact evidence on a changed second proof or failed move", () => {
  const f = fixture();
  let calls = 0;
  expect(() =>
    recoverWindowsSupervisorLease(f.root, enrollment, f.id, () =>
      ++calls === 1 ? current : { ...current, jobName: "Local\\ssh-mcp-pro-" + "1".repeat(32) },
    ),
  ).toThrow(/ownership changed/i);
  expect(readFileSync(f.marker)).toEqual(f.bytes);
  expect(readFileSync(f.evidence)).toEqual(f.bytes);
  boundary.replace.mockImplementationOnce(() => {
    throw Error("native move rejected");
  });
  expect(() => recoverWindowsSupervisorLease(f.root, enrollment, f.id, () => current)).toThrow(
    "native move rejected",
  );
  expect(readFileSync(f.marker)).toEqual(f.bytes);
  expect(readdirSync(f.root).sort()).toEqual(
    ["supervisor-recovered-" + f.id + ".lock", "supervisor.lock"].sort(),
  );
  const recovered = recoverWindowsSupervisorLease(f.root, enrollment, f.id, () => current);
  expect(JSON.parse(readFileSync(f.marker, "utf8")).binding.native).toEqual(current);
  recovered.assertOwned();
  expect(() => f.handle.release()).toThrow(/ownership changed/i);
  recovered.release();
  expect(existsSync(f.marker)).toBe(false);
  expect(readFileSync(f.evidence)).toEqual(f.bytes);
});
test("replacement coordinator fails closed after an uncertain move and preserves changed sentinel", () => {
  const f = fixture();
  boundary.replace.mockImplementationOnce((dir: string, temporary: string) => {
    renameSync(temporary, join(dir, "supervisor.lock"));
    writeFileSync(f.marker, "changed by external owner");
  });
  expect(() => recoverWindowsSupervisorLease(f.root, enrollment, f.id, () => current)).toThrow(
    /replacement could not be verified/i,
  );
  expect(readFileSync(f.marker, "utf8")).toBe("changed by external owner");
  expect(readFileSync(f.evidence)).toEqual(f.bytes);
});
