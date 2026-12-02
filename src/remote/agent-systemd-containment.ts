import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { NativeLeaseIdentity } from "./agent-supervisor-lease.js";

export type SystemdScope = "user" | "system";
type SystemdLeaseIdentity = Extract<NativeLeaseIdentity, { kind: "systemd" }>;
export interface NativeContainment {
  assertIdle(): void;
  assertRelease(): void;
  leaseIdentity?(): NativeLeaseIdentity;
}
interface SystemdEvidence {
  pid: number;
  invocation: string | undefined;
  show(scope: SystemdScope, unit: string): string;
  membership(): string;
  processes(group: string): string;
}
const propertyNames = [
  "Id",
  "LoadState",
  "ActiveState",
  "MainPID",
  "ControlGroup",
  "InvocationID",
  "KillMode",
  "Delegate",
  "Restart",
  "ExitType",
  "SendSIGKILL",
  "KillSignal",
];

function nativeEvidence(): SystemdEvidence {
  if (process.platform !== "linux") throw new Error("Native systemd containment requires Linux");
  return {
    pid: process.pid,
    invocation: process.env.INVOCATION_ID,
    show(scope, unit) {
      return execFileSync(
        "/usr/bin/systemctl",
        [
          "--" + scope,
          "show",
          "--no-pager",
          ...propertyNames.map((name) => "--property=" + name),
          "--",
          unit,
        ],
        {
          encoding: "utf8",
          timeout: 5_000,
          maxBuffer: 64 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    },
    membership: () => readFileSync("/proc/self/cgroup", "utf8"),
    processes(group) {
      const directory = join("/sys/fs/cgroup", group);
      // Delegated or nested groups cannot be treated as an empty flat service.
      if (readdirSync(directory, { withFileTypes: true }).some((entry) => entry.isDirectory()))
        throw new Error("Nested cgroup prevents proof of native containment");
      return readFileSync(join(directory, "cgroup.procs"), "utf8");
    },
  };
}

function parseProperties(text: string): Map<string, string> {
  return new Map(
    text
      .trim()
      .split(/\r?\n/u)
      .map((line) => {
        const separator = line.indexOf("=");
        if (separator < 1) throw new Error("Invalid systemd ownership evidence");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

function validateGroup(group: string, unit: string): boolean {
  return (
    group.startsWith("/") &&
    group.endsWith("/" + unit) &&
    group
      .slice(1)
      .split("/")
      .every(
        (segment) => /^[a-zA-Z0-9_.@-]+$/u.test(segment) && segment !== "." && segment !== "..",
      )
  );
}

function assertContainmentSettings(props: Map<string, string>): void {
  const required = {
    KillMode: "mixed",
    Delegate: "no",
    Restart: "no",
    ExitType: "main",
    SendSIGKILL: "yes",
    KillSignal: "15",
  };
  if (Object.entries(required).some(([key, value]) => props.get(key) !== value))
    throw new Error("Unsafe native systemd containment settings");
}

function validInvocation(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 32 &&
    [...value].every((char) => "0123456789abcdef".includes(char))
  );
}

function assertNativeOwner(
  props: Map<string, string>,
  group: string,
  unit: string,
  evidence: SystemdEvidence,
  stopping: boolean,
): void {
  const member = evidence.membership().trim();
  if (
    !evidence.invocation ||
    !validInvocation(evidence.invocation) ||
    props.get("Id") !== unit ||
    props.get("LoadState") !== "loaded" ||
    !(stopping ? ["active", "activating", "deactivating"] : ["active", "activating"]).includes(
      props.get("ActiveState") ?? "",
    ) ||
    props.get("MainPID") !== String(evidence.pid) ||
    props.get("InvocationID") !== evidence.invocation ||
    !validateGroup(group, unit) ||
    member !== "0::" + group
  )
    throw new Error("Cannot establish native systemd ownership");
}

/** Refuses to infer process exit from a PID or stale lease. This proves only
 * ownership of the current non-delegated cgroup; migration must separately
 * rule out legacy agents outside it. */
export function createSystemdContainment(
  scope: SystemdScope,
  unit: string,
  evidence: SystemdEvidence = nativeEvidence(),
): NativeContainment & {
  leaseIdentity(): SystemdLeaseIdentity;
  assertRecoveryOwnership(
    previous: NativeLeaseIdentity,
    assertOtherAgentsAbsent: () => void,
  ): SystemdLeaseIdentity;
} {
  if (!/^[a-zA-Z0-9_.@-]+\.service$/u.test(unit) || !["user", "system"].includes(scope))
    throw new Error("Invalid native service identity");
  function assertIdle(stopping = false): SystemdLeaseIdentity {
    const props = parseProperties(evidence.show(scope, unit));
    const group = props.get("ControlGroup") ?? "";
    assertNativeOwner(props, group, unit, evidence, stopping);
    assertContainmentSettings(props);
    const pids = evidence.processes(group).trim().split(/\s+/u);
    if (pids.length !== 1 || pids[0] !== String(evidence.pid))
      throw new Error("Native service has a remaining process or uncertain cgroup membership");
    return {
      kind: "systemd" as const,
      scope,
      unit,
      group,
      invocation: props.get("InvocationID") ?? "",
    };
  }
  assertIdle();
  return {
    assertIdle: () => {
      assertIdle();
    },
    assertRelease: () => {
      assertIdle(true);
    },
    leaseIdentity: () => assertIdle(),
    // This proof is valid only inside the fresh, exclusive native user invocation.
    // The owner must additionally prevent launches outside the unit.
    assertRecoveryOwnership(previous, assertOtherAgentsAbsent) {
      const current = assertIdle();
      if (
        current.scope !== "user" ||
        previous.kind !== "systemd" ||
        previous.scope !== current.scope ||
        previous.unit !== current.unit ||
        previous.group !== current.group ||
        !validInvocation(previous.invocation) ||
        previous.invocation === current.invocation
      )
        throw new Error(
          "Native recovery requires a different invocation of the same user unit and cgroup",
        );
      assertOtherAgentsAbsent();
      const checked = assertIdle();
      if (checked.group !== current.group || checked.invocation !== current.invocation)
        throw new Error("Native recovery ownership changed during scan");
      return checked;
    },
  };
}
