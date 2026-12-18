import { describe, expect, test, vi } from "vitest";
import {
  collectLocalAgentRuntimeHealth,
  describeDeviceRuntimeHealth,
} from "../../src/remote/agent-runtime-health.js";
import {
  printAgentUsage,
  printInstallServiceGuidance,
  printUninstallServiceGuidance,
} from "../../src/remote/agent-cli-help.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { sanitizeAgent } from "../../src/remote/http-util.js";
import { agentHostMetadataSchema } from "../../src/remote/schemas.js";
import {
  checkAutomaticUpdate,
  createAutomaticUpdateCycle,
} from "../../src/remote/agent-supervisor-service.js";
import type { RemoteAgentRecord } from "../../src/remote/types.js";

function makeAgent(overrides: Partial<RemoteAgentRecord> = {}): RemoteAgentRecord {
  const now = new Date().toISOString();
  return {
    id: "agt_test_host",
    userId: "github:1",
    alias: "sample-win-pc",
    status: "online",
    profile: "operations",
    policy: createAgentPolicy("operations"),
    policyVersion: 3,
    hostMetadata: {
      hostname: "SAMPLE-WIN",
      os: "Windows_NT",
      arch: "x64",
      platform: "win32",
      agentVersion: "1.29.0",
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** Mirrors the dashboard command: pinned npx release plus the installed legacy package version. */
function expectedWindowsRecoveryCommand(subcommand: string, agentVersion: string): string {
  return (
    `npx --yes --package ssh-mcp-pro@${agentVersion} ssh-mcp-pro-agent update ${subcommand} ` +
    '--maintenance (Get-Content "$env:APPDATA\\npm\\node_modules\\ssh-mcp-pro\\package.json" | ConvertFrom-Json).version'
  );
}

describe("agent runtime health, Windows startup repair scenario, and update deferral", () => {
  test("surfaces exact online-but-disabled Windows startup recovery scenario without falsely marking startup verified", () => {
    const agent = makeAgent({
      status: "online",
      hostMetadata: {
        hostname: "SAMPLE-WIN",
        os: "Windows_NT",
        arch: "x64",
        platform: "win32",
        agentVersion: "1.29.0",
        runtime_health: {
          automaticUpdates: true,
          updateChannel: "stable",
          startupState: "recovery_required",
          migrationPhase: "recovery_required",
          recoveryFrom: "legacy_restoring",
          windowsTaskEnabled: false,
          nextAction: "recovery_required",
        },
      },
    });
    const described = describeDeviceRuntimeHealth(agent);
    expect(described.automaticUpdates).toBe(true);
    expect(described.updateChannel).toBe("stable");
    expect(described.startupState).toBe("recovery_required");
    expect(described.repairRequired).toBe(true);
    expect(described.warningMessage).toBe(
      "Currently connected. May not start automatically next time you sign in to Windows.",
    );
    expect(described.primaryAction).toEqual({
      id: "repair_startup",
      label: "Repair startup",
      command: expectedWindowsRecoveryCommand("recover-windows-disabled-migration", "1.29.0"),
    });

    const sanitized = sanitizeAgent(agent);
    expect(sanitized.runtime_health).toEqual(described);
  });

  test("reports unknown startup/update state for older agents instead of fabricating status", () => {
    const legacy = makeAgent();
    const described = describeDeviceRuntimeHealth(legacy);
    expect(described).toEqual({
      automaticUpdates: null,
      updateChannel: null,
      startupState: "unknown",
      migrationPhase: null,
      windowsTaskEnabled: null,
      updatePendingReason: null,
      repairRequired: false,
      warningMessage: null,
      primaryAction: null,
    });
  });

  test("validates both legacy and runtime_health-enriched host metadata strictly", () => {
    expect(
      agentHostMetadataSchema.parse({
        hostname: "host",
        os: "Linux",
        arch: "x64",
        platform: "linux",
      }),
    ).toBeDefined();
    expect(
      agentHostMetadataSchema.parse({
        hostname: "host",
        os: "Windows_NT",
        arch: "x64",
        platform: "win32",
        runtime_health: {
          automaticUpdates: true,
          updateChannel: "stable",
          startupState: "configured_unverified",
          updatePendingReason: "busy_deferred",
        },
      }),
    ).toBeDefined();
  });

  test("supports early release-signal checks and clear busy-agent deferral messaging", async () => {
    const cycle = createAutomaticUpdateCycle("agt_1", async () => "normal", 60_000);
    expect(cycle.intervalMs).toBe(60_000);
    cycle.requestEarlyCheck?.();
    expect(cycle.intervalMs).toBe(5_000);
    await cycle.check(new AbortController().signal);
    expect(cycle.intervalMs).toBe(60_000);

    const messages: string[] = [];
    const outcome = await checkAutomaticUpdate(
      { update: vi.fn(async () => "deferred" as const) },
      () => ({
        active: { kind: "staged", version: "1.29.0", sha256: "a".repeat(64) },
        previous: null,
        pending: null,
        failure: null,
      }),
      () => true,
      async () => ({ kind: "staged", version: "1.30.0", sha256: "b".repeat(64) }),
      new AbortController().signal,
      (msg) => messages.push(msg),
    );
    expect(outcome).toBe("busy");
    expect(messages.some((m) => m.includes("deferred while busy"))).toBe(true);
  });

  test("covers Linux/Windows offline & online repair variants, healthy states, and CLI help guidance across platforms", () => {
    // Offline Windows disabled task
    const winOffline = describeDeviceRuntimeHealth(
      makeAgent({
        status: "offline",
        hostMetadata: {
          hostname: "WIN",
          os: "Windows_NT",
          arch: "x64",
          platform: "win32",
          agentVersion: "1.29.0",
          runtime_health: {
            automaticUpdates: false,
            startupState: "disabled",
            windowsTaskEnabled: false,
          },
        },
      }),
    );
    expect(winOffline.repairRequired).toBe(true);
    expect(winOffline.warningMessage).toContain("Windows startup task needs repair");
    expect(winOffline.primaryAction?.command).toContain("recover-windows-disabled-migration");

    // Windows pre-cutover migration recovery (legacy_stopping)
    const winPrecutover = describeDeviceRuntimeHealth(
      makeAgent({
        status: "online",
        hostMetadata: {
          hostname: "WIN",
          os: "Windows_NT",
          arch: "x64",
          platform: "win32",
          agentVersion: "1.29.0",
          runtime_health: {
            automaticUpdates: true,
            updateChannel: "stable",
            migrationPhase: "recovery_required",
            recoveryFrom: "legacy_stopping",
          },
        },
      }),
    );
    expect(winPrecutover.primaryAction?.command).toBe(
      expectedWindowsRecoveryCommand("recover-windows-migration", "1.29.0"),
    );

    // Online & offline Linux recovery
    const linuxOnline = describeDeviceRuntimeHealth(
      makeAgent({
        status: "online",
        hostMetadata: {
          hostname: "LNX",
          os: "Linux",
          arch: "x64",
          platform: "linux",
          agentVersion: "1.29.0",
          runtime_health: {
            automaticUpdates: true,
            updateChannel: "stable",
            migrationPhase: "rolled_back",
          },
        },
      }),
    );
    expect(linuxOnline.repairRequired).toBe(true);
    expect(linuxOnline.primaryAction?.command).toBe("ssh-mcp-pro-agent update status");

    const linuxOffline = describeDeviceRuntimeHealth(
      makeAgent({
        status: "offline",
        hostMetadata: {
          hostname: "LNX",
          os: "Linux",
          arch: "x64",
          platform: "linux",
          agentVersion: "1.29.0",
          runtime_health: { nextAction: "recovery_required" },
        },
      }),
    );
    expect(linuxOffline.warningMessage).toContain("local repair");

    // Healthy configured_unverified state
    const healthy = describeDeviceRuntimeHealth(
      makeAgent({
        status: "online",
        hostMetadata: {
          hostname: "LNX",
          os: "Linux",
          arch: "x64",
          platform: "linux",
          agentVersion: "1.29.0",
          runtime_health: {
            automaticUpdates: true,
            updateChannel: "stable",
            startupState: "configured_unverified",
            updatePendingReason: "busy_deferred",
          },
        },
      }),
    );
    expect(healthy.repairRequired).toBe(false);
    expect(healthy.startupState).toBe("configured_unverified");
    expect(healthy.updatePendingReason).toBe("busy_deferred");

    // Missing config returns undefined cleanly without throwing
    expect(
      collectLocalAgentRuntimeHealth("/nonexistent-path/agent.json", "1.29.0"),
    ).toBeUndefined();

    // CLI help guidance covers win32, darwin, and linux
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const lines: string[] = [];
      printAgentUsage((l) => lines.push(l));
      printInstallServiceGuidance((l) => lines.push(l), "/cfg/agent.json", undefined, platform);
      printUninstallServiceGuidance((l) => lines.push(l), platform);
      expect(lines.length).toBeGreaterThan(5);
    }
  });
});

test("reports launch mode independently of the saved update preference", () => {
  for (const launchMode of ["supervised", "standalone"] as const) {
    const agent = makeAgent();
    const runtime_health = { automaticUpdates: true, launchMode };
    const host = { hostname: "test", os: "Linux", arch: "x64", platform: "linux", runtime_health };
    agent.hostMetadata = { ...agentHostMetadataSchema.parse(host), agentVersion: "1.35.2" };
    expect(describeDeviceRuntimeHealth(agent)).toMatchObject(runtime_health);
  }
  expect(describeDeviceRuntimeHealth(makeAgent()).launchMode).toBeUndefined();
});
