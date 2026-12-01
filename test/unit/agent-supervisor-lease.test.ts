import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { acquireSupervisorLease } from "../../src/remote/agent-supervisor-lease.js";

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
