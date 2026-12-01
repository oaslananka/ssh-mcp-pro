import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  realpathSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";
import {
  acquireSupervisorLease,
  recoverWindowsSupervisorLease,
  readSupervisorLeaseRecord,
} from "../../src/remote/agent-supervisor-lease.js";

// A fixture must establish the same private directory contract as the product.
function privateLeaseFixture(prefix: string): string {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  try {
    if (process.platform === "win32") {
      const script = [
        "$ErrorActionPreference='Stop'",
        "$path=$env:SSH_MCP_TEST_LEASE_ROOT",
        "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
        "$acl=[Security.AccessControl.DirectorySecurity]::new()",
        "$acl.SetOwner($sid)",
        "$acl.SetAccessRuleProtection($true,$false)",
        "foreach($principal in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))){",
        " $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
        "}",
        "[IO.Directory]::SetAccessControl($path,$acl)",
      ].join("\n");
      execFileSync(
        join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: { ...process.env, SSH_MCP_TEST_LEASE_ROOT: root },
          timeout: 10_000,
          windowsHide: true,
          stdio: "pipe",
        },
      );
    }
    assertPrivateSupervisorPaths([{ path: root, kind: "directory" }]);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test("Windows lease records retain native session identity and distinguish older unbound jobs", () => {
  const root = privateLeaseFixture("ssh-windows-lease-session-");
  const enrollment = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
  const job = { kind: "windows-job" as const, jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32) };
  const session = {
    sessionId: 2,
    authenticationId: "000000000001abcd",
    userSid: "S-1-5-21-100-200-300-1001",
  };
  try {
    for (const native of [
      job,
      { ...job, session },
      { ...job, session, logonProof: { ciphertext: "a".repeat(64), digest: "b".repeat(64) } },
    ]) {
      const lease = acquireSupervisorLease(root, {
        deviceId: enrollment.deviceId,
        enrollmentFingerprint: enrollment.fingerprint,
        native,
      });
      expect(readSupervisorLeaseRecord(root, enrollment)).toMatchObject({ binding: { native } });
      lease.release();
    }
    expect(() =>
      acquireSupervisorLease(root, {
        deviceId: enrollment.deviceId,
        enrollmentFingerprint: enrollment.fingerprint,
        native: { ...job, session: { ...session, authenticationId: "bad" } },
      }),
    ).toThrow();
    expect(existsSync(join(root, "supervisor.lock"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform === "win32")(
  "Windows lease replacement cannot run on another platform",
  () => {
    expect(() =>
      recoverWindowsSupervisorLease(
        "unused",
        { deviceId: "fixture", fingerprint: "a".repeat(64) },
        "unused",
        () => {
          throw new Error("proof must not run");
        },
      ),
    ).toThrow("Native Windows recovery requires Windows");
  },
);

function windowsRecoveryFixture() {
  const root = privateLeaseFixture("ssh-windows-recovery-");
  const marker = join(root, "supervisor.lock");
  const enrollment = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
  const native = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
    session: { sessionId: 2, authenticationId: "b".repeat(16), userSid: "S-1-5-21-100" },
    logonProof: { ciphertext: "c".repeat(64), digest: "d".repeat(64) },
  };
  const current = {
    ...native,
    jobName: "Local\\ssh-mcp-pro-" + "e".repeat(32),
    logonProof: { ciphertext: "f".repeat(64), digest: "1".repeat(64) },
  };
  const original = acquireSupervisorLease(root, {
    deviceId: enrollment.deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    native,
  });
  const bytes = readFileSync(marker);
  const id = JSON.parse(bytes.toString()).id as string;
  return {
    root,
    marker,
    enrollment,
    native,
    current,
    original,
    bytes,
    id,
    evidence: join(root, "supervisor-recovered-" + id + ".lock"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test.skipIf(process.platform !== "win32")(
  "Windows replacement retains exact evidence and never opens an acquisition gap",
  () => {
    const f = windowsRecoveryFixture();
    try {
      let proofs = 0;
      const lease = recoverWindowsSupervisorLease(f.root, f.enrollment, f.id, (previous) => {
        expect(previous).toEqual(f.native);
        expect(readFileSync(f.marker)).toEqual(f.bytes);
        expect(() => acquireSupervisorLease(f.root)).toThrow(/recovery/i);
        proofs++;
        return f.current;
      });
      expect(proofs).toBe(2);
      expect(readFileSync(f.evidence)).toEqual(f.bytes);
      expect(readSupervisorLeaseRecord(f.root, f.enrollment)).toMatchObject({
        binding: { native: f.current },
      });
      expect(() => f.original.release()).toThrow(/ownership changed/i);
      lease.release();
      expect(readdirSync(f.root)).toEqual(["supervisor-recovered-" + f.id + ".lock"]);
    } finally {
      f.cleanup();
    }
  },
  120000,
);

test.skipIf(process.platform !== "win32")(
  "Windows recovery refuses mismatched identity, second proof failure and conflicting evidence",
  () => {
    const f = windowsRecoveryFixture();
    try {
      for (const candidate of [
        f.native,
        { ...f.current, session: undefined },
        { ...f.current, logonProof: undefined },
        { ...f.current, session: { ...f.current.session, sessionId: 3 } },
      ]) {
        expect(() =>
          recoverWindowsSupervisorLease(f.root, f.enrollment, f.id, () => candidate),
        ).toThrow(/identity|binding/i);
      }
      expect(() =>
        recoverWindowsSupervisorLease(f.root, f.enrollment, "wrong", () => f.current),
      ).toThrow(/confirmation/i);
      let count = 0;
      expect(() =>
        recoverWindowsSupervisorLease(f.root, f.enrollment, f.id, () => {
          if (++count === 2) throw Error("proof unavailable");
          return f.current;
        }),
      ).toThrow("proof unavailable");
      expect(readFileSync(f.marker)).toEqual(f.bytes);
      expect(readFileSync(f.evidence)).toEqual(f.bytes);
      writeFileSync(f.evidence, "conflict");
      expect(() =>
        recoverWindowsSupervisorLease(f.root, f.enrollment, f.id, () => f.current),
      ).toThrow(/evidence/i);
      expect(readFileSync(f.marker)).toEqual(f.bytes);
      expect(readdirSync(f.root).sort()).toEqual(
        ["supervisor.lock", "supervisor-recovered-" + f.id + ".lock"].sort(),
      );
    } finally {
      f.cleanup();
    }
  },
  120000,
);

test.skipIf(process.platform !== "win32")(
  "Windows recovery preserves a concurrently changed marker and rejects unsealed previous records",
  () => {
    const f = windowsRecoveryFixture();
    try {
      let count = 0;
      expect(() =>
        recoverWindowsSupervisorLease(f.root, f.enrollment, f.id, () => {
          if (++count === 2) writeFileSync(f.marker, "changed");
          return f.current;
        }),
      ).toThrow(/changed/i);
      expect(readFileSync(f.marker, "utf8")).toBe("changed");
      expect(readFileSync(f.evidence)).toEqual(f.bytes);
      rmSync(f.marker);
      const old = { ...f.native, logonProof: undefined };
      const oldLease = acquireSupervisorLease(f.root, {
        deviceId: f.enrollment.deviceId,
        enrollmentFingerprint: f.enrollment.fingerprint,
        native: old,
      });
      const bytes = readFileSync(f.marker);
      const id = JSON.parse(bytes.toString()).id as string;
      expect(() =>
        recoverWindowsSupervisorLease(f.root, f.enrollment, id, () => {
          throw Error("must not run");
        }),
      ).toThrow(/sealed Windows lease binding/i);
      expect(readFileSync(f.marker)).toEqual(bytes);
      oldLease.release();
    } finally {
      f.cleanup();
    }
  },
  120000,
);
