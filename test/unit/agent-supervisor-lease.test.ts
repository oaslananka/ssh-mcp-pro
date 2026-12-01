import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";
import {
  acquireSupervisorLease,
  authorizeSystemdRecoveryRequest,
  consumeSystemdRecoveryRequest,
  recoverSystemdSupervisorLease,
  recoverWindowsSupervisorLease,
  readSupervisorLeaseRecord,
} from "../../src/remote/agent-supervisor-lease.js";

test("exclusive supervisor lease survives a competing acquisition and releases explicitly", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervisor-lease-"));
  try {
    const first = acquireSupervisorLease(root);
    expect(() => acquireSupervisorLease(root)).toThrow(/already|recovery/i);
    first.release();
    const second = acquireSupervisorLease(root);
    second.release();
    expect(existsSync(join(root, "supervisor.lock"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale lease is never automatically stolen based on a PID or its age", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervisor-stale-"));
  try {
    const marker = join(root, "supervisor.lock");
    const original = JSON.stringify({ pid: 1, startedAt: "2000-01-01T00:00:00Z" });
    writeFileSync(marker, original);
    expect(() => acquireSupervisorLease(root)).toThrow(/recovery/i);
    expect(readFileSync(marker, "utf8")).toBe(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a redirected lock is neither followed nor removed", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervisor-redirect-"));
  try {
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, join(root, "supervisor.lock"), "junction");
    expect(() => acquireSupervisorLease(root)).toThrow();
    expect(existsSync(target)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release refuses a replaced lock and leaves the replacement intact", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervisor-replacement-"));
  try {
    const lease = acquireSupervisorLease(root);
    const marker = join(root, "supervisor.lock");
    // Simulates an external operator replacing the marker.
    rmSync(marker);
    writeFileSync(marker, "replacement");
    expect(() => lease.release()).toThrow(/changed|ownership/i);
    expect(readFileSync(marker, "utf8")).toBe("replacement");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a mismatched native cgroup before creating a bound lease", () => {
  const root = mkdtempSync(join(tmpdir(), "ssh-supervisor-invalid-binding-"));
  try {
    expect(() =>
      acquireSupervisorLease(root, {
        deviceId: "agt_fixture",
        enrollmentFingerprint: "a".repeat(64),
        native: {
          kind: "systemd",
          scope: "user",
          unit: "ssh-mcp-pro-agent.service",
          group: "/user.slice/other.service",
          invocation: "b".repeat(32),
        },
      }),
    ).toThrow(/cgroup identity/i);
    expect(existsSync(join(root, "supervisor.lock"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function recoveryFixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ssh-supervisor-recovery-"));
  const marker = join(root, "supervisor.lock");
  const enrollment = { deviceId: "agt_fixture", fingerprint: "a".repeat(64) };
  const native = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit: "ssh-mcp-pro-agent.service",
    group: "/user.slice/ssh-mcp-pro-agent.service",
    invocation: "b".repeat(32),
  };
  const original = acquireSupervisorLease(root, {
    deviceId: enrollment.deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    native,
  });
  const bytes = readFileSync(marker);
  const id: string = JSON.parse(bytes.toString()).id;
  const current = { ...native, invocation: "c".repeat(32) };
  return {
    root,
    marker,
    enrollment,
    native,
    original,
    bytes,
    id,
    current,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test.skipIf(process.platform !== "linux")(
  "explicit native recovery preserves exact evidence and replaces the sentinel without an acquisition gap",
  () => {
    const f = recoveryFixture();
    try {
      let checks = 0;
      const recovered = recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, (previous) => {
        expect(previous).toEqual(f.native);
        expect(readFileSync(f.marker)).toEqual(f.bytes);
        expect(() => acquireSupervisorLease(f.root)).toThrow(/recovery/i);
        checks++;
        return f.current;
      });
      expect(checks).toBe(2);
      expect(readFileSync(join(f.root, "supervisor-recovered-" + f.id + ".lock"))).toEqual(f.bytes);
      expect(JSON.parse(readFileSync(f.marker, "utf8")).binding.native).toEqual(f.current);
      expect(() => f.original.release()).toThrow(/ownership changed/i);
      recovered.assertOwned();
      recovered.release();
      expect(existsSync(f.marker)).toBe(false);
      expect(readFileSync(join(f.root, "supervisor-recovered-" + f.id + ".lock"))).toEqual(f.bytes);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "native recovery refuses wrong confirmation, enrollment, same invocation and failed native proof without changing the marker",
  () => {
    const f = recoveryFixture();
    try {
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, "wrong", () => f.current),
      ).toThrow("Recovery lease confirmation does not match");
      expect(() =>
        recoverSystemdSupervisorLease(
          f.root,
          { ...f.enrollment, fingerprint: "d".repeat(64) },
          f.id,
          () => f.current,
        ),
      ).toThrow("Supervisor lease enrollment identity changed");
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, () => f.native),
      ).toThrow("Native recovery identity does not match");
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, () => {
          throw new Error("native proof unavailable");
        }),
      ).toThrow("native proof unavailable");
      expect(readFileSync(f.marker)).toEqual(f.bytes);
      expect(readdirSync(f.root)).toEqual(["supervisor.lock"]);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "recovery never overwrites a marker changed during the second proof",
  () => {
    const f = recoveryFixture();
    try {
      let checks = 0;
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, () => {
          if (++checks === 2) writeFileSync(f.marker, "replacement");
          return f.current;
        }),
      ).toThrow("Supervisor lease changed during recovery");
      expect(readFileSync(f.marker, "utf8")).toBe("replacement");
      expect(readFileSync(join(f.root, "supervisor-recovered-" + f.id + ".lock"))).toEqual(f.bytes);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "legacy unbound leases cannot be recovered by the native replacement path",
  () => {
    const f = recoveryFixture();
    try {
      f.original.release();
      const old = acquireSupervisorLease(f.root);
      const bytes = readFileSync(f.marker);
      const id: string = JSON.parse(bytes.toString()).id;
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, id, () => f.current),
      ).toThrow("Native recovery requires a bound systemd lease");
      expect(readFileSync(f.marker)).toEqual(bytes);
      old.release();
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "recovery can resume with identical retained evidence but refuses conflicting evidence",
  () => {
    const f = recoveryFixture();
    try {
      const evidence = join(f.root, "supervisor-recovered-" + f.id + ".lock");
      writeFileSync(evidence, "different evidence", { mode: 0o600 });
      expect(() =>
        recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, () => f.current),
      ).toThrow("Existing recovery evidence differs");
      expect(readFileSync(f.marker)).toEqual(f.bytes);
      expect(readFileSync(evidence, "utf8")).toBe("different evidence");
      writeFileSync(evidence, f.bytes);
      const recovered = recoverSystemdSupervisorLease(f.root, f.enrollment, f.id, () => f.current);
      recovered.release();
      expect(readFileSync(evidence)).toEqual(f.bytes);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "owner recovery authorization is exact, private and consumed once",
  () => {
    const f = recoveryFixture();
    try {
      const request = join(f.root, "supervisor-recovery-request.json");
      expect(() => authorizeSystemdRecoveryRequest(f.root, f.enrollment, "wrong", 1000)).toThrow(
        /confirmation/i,
      );
      expect(existsSync(request)).toBe(false);
      const expiresAt = authorizeSystemdRecoveryRequest(f.root, f.enrollment, f.id, 1000);
      expect(expiresAt).toBe(301000);
      expect(() => authorizeSystemdRecoveryRequest(f.root, f.enrollment, f.id, 2000)).toThrow(
        /already exists/i,
      );
      expect(() =>
        consumeSystemdRecoveryRequest(
          f.root,
          () => ({ ...f.enrollment, fingerprint: "b".repeat(64) }),
          2000,
        ),
      ).toThrow(/enrollment/i);
      expect(existsSync(request)).toBe(true);
      expect(consumeSystemdRecoveryRequest(f.root, () => f.enrollment, 2000)).toBe(f.id);
      expect(existsSync(request)).toBe(false);
      expect(
        consumeSystemdRecoveryRequest(
          f.root,
          () => {
            throw Error("no request");
          },
          2000,
        ),
      ).toBeUndefined();
      expect(readFileSync(f.marker)).toEqual(f.bytes);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "expired or future-dated authorization cannot recover a lease",
  () => {
    const f = recoveryFixture();
    try {
      authorizeSystemdRecoveryRequest(f.root, f.enrollment, f.id, 1000);
      expect(consumeSystemdRecoveryRequest(f.root, () => f.enrollment, 301001)).toBeUndefined();
      authorizeSystemdRecoveryRequest(f.root, f.enrollment, f.id, 1000);
      expect(consumeSystemdRecoveryRequest(f.root, () => f.enrollment, 999)).toBeUndefined();
      expect(readFileSync(f.marker)).toEqual(f.bytes);
    } finally {
      f.cleanup();
    }
  },
);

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
        "Set-Acl -LiteralPath $path -AclObject $acl",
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
