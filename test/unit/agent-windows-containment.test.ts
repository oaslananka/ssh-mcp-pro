import { expect, test, vi } from "vitest";
import { createWindowsContainment } from "../../src/remote/agent-windows-containment.js";

function fixture() {
  const snapshot = {
    session: {
      sessionId: 2,
      authenticationId: "000000000001abcd",
      userSid: "S-1-5-21-100-200-300-1001",
    },
    flags: 8192,
    assigned: 3,
    pids: [100, 200, 300],
    probePid: 300,
    consolePids: [] as number[],
  };
  const logonProof = { ciphertext: "a".repeat(64), digest: "b".repeat(64) };
  const evidence = {
    pid: 200,
    parentPid: 100,
    hostPid: "100",
    jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
    inspect: vi.fn(() => ({ ...snapshot })),
    createLogonProof: vi.fn(() => logonProof),
    verifyLogonProof: vi.fn((_proof: unknown) => true),
    probePrevious: vi.fn((_job: string) => ({ session: snapshot.session, errorCode: 2 })),
  };
  return { snapshot, evidence, logonProof };
}
test("accepts only a kill-on-close job with the exact host, supervisor and transient query process", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  guard.assertIdle();
  guard.assertRelease();
  expect(f.evidence.inspect).toHaveBeenCalledTimes(3);
});
test("rejects another remaining process before launch or lease release", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  f.snapshot.pids = [100, 200, 300, 400];
  f.snapshot.assigned = 4;
  expect(() => guard.assertIdle()).toThrow(/remaining process/i);
  expect(() => guard.assertRelease()).toThrow(/remaining process/i);
});
test("rejects breakaway limits and missing kill-on-close", () => {
  const f = fixture();
  for (const flags of [0, 8192 | 2048, 8192 | 4096]) {
    f.snapshot.flags = flags;
    expect(() => createWindowsContainment(f.evidence)).toThrow(/containment/i);
  }
});
test("rejects incomplete membership and incorrect host identity", () => {
  const f = fixture();
  f.snapshot.assigned = 4;
  expect(() => createWindowsContainment(f.evidence)).toThrow(/membership/i);
  f.snapshot.assigned = 3;
  f.snapshot.pids = [100, 200, 999];
  expect(() => createWindowsContainment(f.evidence)).toThrow(/membership/i);
  f.snapshot.pids = [100, 200, 300];
  f.evidence.hostPid = "999";
  expect(() => createWindowsContainment(f.evidence)).toThrow(/ownership/i);
});

test("allows only native-probe-identified operating system console infrastructure", () => {
  const f = fixture();
  f.snapshot.pids = [100, 200, 300, 400];
  f.snapshot.assigned = 4;
  f.snapshot.consolePids = [400];
  const guard = createWindowsContainment(f.evidence);
  f.snapshot.pids.push(500);
  f.snapshot.assigned = 5;
  expect(() => guard.assertRelease()).toThrow(/remaining process/i);
  f.snapshot.consolePids = [999];
  expect(() => guard.assertIdle()).toThrow(/membership/i);
});

test("recovery identity is bound to the freshly verified native job", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  expect(guard.leaseIdentity()).toEqual({
    kind: "windows-job",
    jobName: f.evidence.jobName,
    session: f.snapshot.session,
    logonProof: f.logonProof,
  });
  f.snapshot.pids.push(400);
  f.snapshot.assigned = 4;
  expect(() => guard.leaseIdentity()).toThrow(/remaining process/i);
});

test("recovery requires the same native logon and a distinct conclusively absent previous job", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  const previous = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32),
    session: f.snapshot.session,
    logonProof: f.logonProof,
  };
  const scan = vi.fn();
  expect(guard.assertRecoveryOwnership(previous, scan)).toEqual(guard.leaseIdentity());
  expect(f.evidence.probePrevious).toHaveBeenCalledTimes(2);
  expect(f.evidence.probePrevious).toHaveBeenCalledWith(previous.jobName);
  expect(scan).toHaveBeenCalledTimes(1);
});

test("a missing session binding, changed logon, existing job, or access error never proves recovery", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  const old = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32),
    session: f.snapshot.session,
    logonProof: f.logonProof,
  };
  const scan = vi.fn();
  for (const previous of [
    { kind: "windows-job" as const, jobName: old.jobName },
    { ...old, jobName: f.evidence.jobName },
    { ...old, session: { ...old.session, sessionId: 3 } },
    { ...old, session: { ...old.session, authenticationId: "000000000000abcd" } },
    { ...old, session: { ...old.session, userSid: "S-1-5-18" } },
  ]) {
    expect(() => guard.assertRecoveryOwnership(previous, scan)).toThrow(
      /identity|session|binding/i,
    );
  }
  expect(f.evidence.probePrevious).not.toHaveBeenCalled();
  for (const errorCode of [0, 5, 6, 123]) {
    f.evidence.probePrevious.mockReturnValueOnce({ session: f.snapshot.session, errorCode });
    expect(() => guard.assertRecoveryOwnership(old, scan)).toThrow(/previous.*job/i);
  }
  expect(scan).not.toHaveBeenCalled();
});

test("a changed namespace or a job reappearing during the external process scan refuses recovery", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  const old = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32),
    session: f.snapshot.session,
    logonProof: f.logonProof,
  };
  f.evidence.probePrevious.mockReturnValueOnce({
    session: { ...f.snapshot.session, sessionId: 3 },
    errorCode: 2,
  });
  expect(() => guard.assertRecoveryOwnership(old, vi.fn())).toThrow(/session/i);
  expect(() =>
    guard.assertRecoveryOwnership(old, () => {
      f.evidence.probePrevious.mockReturnValueOnce({ session: f.snapshot.session, errorCode: 0 });
    }),
  ).toThrow(/previous.*job/i);
  expect(() =>
    guard.assertRecoveryOwnership(old, () => {
      f.snapshot.session = { ...f.snapshot.session, sessionId: 9 };
    }),
  ).toThrow(/session/i);
});

test("native job names are exact strings without coercion or trailing characters", () => {
  const f = fixture();
  const valid = f.evidence.jobName;
  for (const invalid of [
    valid + "\n",
    valid.toUpperCase(),
    valid.slice(0, -1),
    { toString: () => valid } as unknown as string,
  ]) {
    f.evidence.jobName = invalid;
    expect(() => createWindowsContainment(f.evidence)).toThrow(/ownership/i);
  }
  f.evidence.jobName = valid;
  const guard = createWindowsContainment(f.evidence);
  const old = "Local\\ssh-mcp-pro-" + "b".repeat(32);
  const scan = vi.fn();
  for (const invalid of [
    old + "\n",
    old.toUpperCase(),
    old.slice(0, -1),
    { toString: () => old } as unknown as string,
  ]) {
    expect(() =>
      guard.assertRecoveryOwnership(
        {
          kind: "windows-job",
          jobName: invalid,
          session: f.snapshot.session,
          logonProof: f.logonProof,
        },
        scan,
      ),
    ).toThrow(/identity|binding/i);
  }
  expect(f.evidence.probePrevious).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
});

test("same numeric session cannot recover without a valid boot-volatile native logon proof", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  const previous = {
    kind: "windows-job" as const,
    jobName: "Local\\ssh-mcp-pro-" + "b".repeat(32),
    session: f.snapshot.session,
    logonProof: f.logonProof,
  };
  const scan = vi.fn();
  expect(() => guard.assertRecoveryOwnership({ ...previous, logonProof: undefined }, scan)).toThrow(
    /logon proof/i,
  );
  f.evidence.verifyLogonProof.mockReturnValueOnce(false);
  expect(() => guard.assertRecoveryOwnership(previous, scan)).toThrow(/logon proof/i);
  expect(scan).not.toHaveBeenCalled();
  expect(f.evidence.probePrevious).not.toHaveBeenCalled();
  f.evidence.verifyLogonProof.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(() => guard.assertRecoveryOwnership(previous, scan)).toThrow(/logon proof/i);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(f.evidence.verifyLogonProof).toHaveBeenCalledWith(previous.logonProof);
});

test("new lease proof is stable for the guard and malformed native proof is rejected", () => {
  const f = fixture();
  const guard = createWindowsContainment(f.evidence);
  expect(guard.leaseIdentity()).toEqual(guard.leaseIdentity());
  expect(f.evidence.createLogonProof).toHaveBeenCalledTimes(1);
  f.evidence.createLogonProof.mockReturnValueOnce({ ciphertext: "short", digest: "b".repeat(64) });
  expect(() => createWindowsContainment(f.evidence).leaseIdentity()).toThrow();
});
