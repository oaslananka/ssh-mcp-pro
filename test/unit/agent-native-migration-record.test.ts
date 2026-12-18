import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { migrateNativeService } from "../../src/remote/agent-native-migration.js";
import {
  prepareAgentMigration,
  runAgentUpdateCommand,
} from "../../src/remote/agent-update-release.js";
import {
  createNativeMigrationRecord,
  readNativeMigrationRecord,
  resumeWindowsPrecutoverRecord,
  resumeWindowsDisabledOriginalRecord,
} from "../../src/remote/agent-native-migration-record.js";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-native-migration-record-"));
  const config = join(root, "agent.json");
  const enrollment = JSON.stringify({
    agentId: "agt_fixture",
    alias: "Fixture",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    enrolledAt: nowIso(),
    policy: createAgentPolicy("operations"),
  });
  writeFileSync(config, enrollment, { mode: 0o600 });
  const definition = Buffer.from("[Service]\nExecStart=/opt/agent run\n");
  const input = {
    deviceId: "agt_fixture",
    baseline: {
      kind: "staged" as const,
      version: "1.20.0",
      sha256: "a".repeat(64),
      sourceSha: "b".repeat(40),
    },
    legacy: {
      platform: "systemd-user" as const,
      definition: definition.toString("base64"),
      definitionSha256: createHash("sha256").update(definition).digest("hex"),
      enabled: true,
    },
  };
  return {
    root,
    config,
    enrollment,
    input,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
test("persists exact original service definition and transition intent across reopen", () => {
  const f = fixture();
  try {
    const record = createNativeMigrationRecord(f.config, f.input);
    record.advance("legacy_stopping");
    record.close();
    const state = readNativeMigrationRecord(f.config);
    expect(state.phase).toBe("legacy_stopping");
    expect(state.legacy).toEqual(f.input.legacy);
    expect(state.baseline).toEqual(f.input.baseline);
    expect(state.deviceId).toBe("agt_fixture");
    expect(JSON.stringify(state)).not.toContain("PRIVATE KEY");
    expect(readNativeMigrationRecord(f.config)).toEqual(state);
    expect(readNativeMigrationRecord(f.config).phase).not.toBe("committed");
    expect(() => createNativeMigrationRecord(f.config, f.input)).toThrow(/existing|recovery/i);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("rejects illegal phase changes and retains the previous recorded state", () => {
  const f = fixture();
  try {
    const record = createNativeMigrationRecord(f.config, f.input);
    try {
      expect(() => record.advance("committed")).toThrow(/transition/i);
      record.advance("legacy_stopping");
      record.advance("legacy_stopped");
      record.advance("trial_starting");
      record.advance("trial_stopping");
      record.advance("trial_stopped");
      record.advance("legacy_restoring");
      record.advance("rolled_back");
      expect(() => record.advance("trial_starting")).toThrow(/transition/i);
      expect(readNativeMigrationRecord(f.config).phase).toBe("rolled_back");
    } finally {
      record.close();
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("rejects altered definition and mismatched device before creating a recovery record", () => {
  const f = fixture();
  try {
    expect(() =>
      createNativeMigrationRecord(f.config, {
        ...f.input,
        legacy: { ...f.input.legacy, definitionSha256: "c".repeat(64) },
      }),
    ).toThrow(/definition/i);
    expect(() => createNativeMigrationRecord(f.config, { ...f.input, deviceId: "other" })).toThrow(
      /device/i,
    );
    expect(existsSync(join(f.root, "migration"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("read-only recovery refuses a changed enrollment instead of applying the saved definition", () => {
  const f = fixture();
  try {
    const record = createNativeMigrationRecord(f.config, f.input);
    record.close();
    const config = JSON.parse(f.enrollment);
    config.controlPlanePublicKeyPem = generateEd25519PemKeyPair().publicKeyPem;
    writeFileSync(f.config, JSON.stringify(config));
    expect(() => readNativeMigrationRecord(f.config)).toThrow(/enrollment/i);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("records the last confirmed phase when explicit recovery is required", () => {
  const f = fixture();
  try {
    const record = createNativeMigrationRecord(f.config, f.input);
    record.advance("legacy_stopping");
    record.advance("recovery_required");
    record.close();
    expect(readNativeMigrationRecord(f.config)).toMatchObject({
      phase: "recovery_required",
      recoveryFrom: "legacy_stopping",
    });
  } finally {
    f.cleanup();
  }
}, 30_000);

test("coordinator persists actual cutover and rollback state, and status omits original definition", async () => {
  const f = fixture();
  let record: ReturnType<typeof createNativeMigrationRecord> | undefined;
  const noop = async () => {};
  try {
    expect(
      await migrateNativeService({
        preflight: noop,
        preserveLegacy: async () => {
          record = createNativeMigrationRecord(f.config, f.input);
        },
        recordPhase: async (phase) => {
          record!.advance(phase);
        },
        stopLegacy: async () => {
          expect(readNativeMigrationRecord(f.config).phase).toBe("legacy_stopping");
        },
        assertLegacyStopped: noop,
        startTrial: async () => {
          expect(readNativeMigrationRecord(f.config).phase).toBe("trial_starting");
        },
        confirmTrial: async () => {
          throw new Error("fixture proof rejected");
        },
        commit: vi.fn(noop),
        stopTrial: async () => {
          expect(readNativeMigrationRecord(f.config).phase).toBe("trial_stopping");
        },
        assertTrialStopped: noop,
        restoreLegacy: async () => {
          const saved = readNativeMigrationRecord(f.config);
          expect(saved.phase).toBe("legacy_restoring");
          expect(saved.legacy).toEqual(f.input.legacy);
        },
        confirmLegacy: noop,
        recordRecoveryRequired: async () => {
          record!.advance("recovery_required");
        },
      }),
    ).toBe("rolled_back");
    record?.close();
    record = undefined;
    const status = await runAgentUpdateCommand(["update", "migration-status"], "1.20.0", f.config);
    expect(status).toMatchObject({
      deviceId: "agt_fixture",
      phase: "rolled_back",
      recoveryFrom: null,
      platform: "systemd-user",
      baseline: f.input.baseline,
      serviceState: "not_verified",
    });
    expect(status).not.toHaveProperty("legacy");
    expect(JSON.stringify(status)).not.toContain(f.input.legacy.definition);
  } finally {
    record?.close();
    f.cleanup();
  }
}, 45_000);

test("existing recovery record prevents initial migration preparation before network access", async () => {
  const f = fixture();
  try {
    createNativeMigrationRecord(f.config, f.input).close();
    const fetcher = vi.fn<typeof fetch>();
    await expect(prepareAgentMigration(f.config, "1.20.0", fetcher)).rejects.toThrow(
      /existing.*migration/i,
    );
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
}, 30_000);

function windowsRetryFixture() {
  const f = fixture();
  const fallback = Buffer.from("verified fallback definition");
  const input = {
    ...f.input,
    legacy: {
      ...f.input.legacy,
      platform: "windows-task" as const,
      backupSha256: "c".repeat(64),
      reconstructedFallback: {
        definition: fallback.toString("base64"),
        definitionSha256: createHash("sha256").update(fallback).digest("hex"),
      },
    },
  };
  return { ...f, input };
}

test("one Windows pre-cutover retry archives the exact original failure atomically", () => {
  const f = windowsRetryFixture();
  try {
    const first = createNativeMigrationRecord(f.config, f.input);
    first.advance("legacy_stopping");
    first.advance("recovery_required");
    first.close();
    const previous = readNativeMigrationRecord(f.config);
    const retry = resumeWindowsPrecutoverRecord(f.config, previous, f.input);
    retry.advance("legacy_stopping");
    retry.advance("recovery_required");
    retry.close();
    const after = readNativeMigrationRecord(f.config);
    expect(after).toEqual(previous);
    const db = new DatabaseSync(join(f.root, "migration", "recovery.db"), { readOnly: true });
    try {
      const archived = db
        .prepare("SELECT previous_state FROM windows_precutover_retry WHERE id=1")
        .get();
      expect(JSON.parse(String(archived?.previous_state))).toEqual(previous);
    } finally {
      db.close();
    }
    expect(() => resumeWindowsPrecutoverRecord(f.config, after, f.input)).toThrow();
    expect(readNativeMigrationRecord(f.config)).toEqual(previous);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("pre-cutover retry rejects changed source and any later-phase failure", () => {
  const f = windowsRetryFixture();
  try {
    const first = createNativeMigrationRecord(f.config, f.input);
    first.advance("legacy_stopping");
    first.advance("legacy_stopped");
    first.advance("recovery_required");
    first.close();
    const previous = readNativeMigrationRecord(f.config);
    expect(() => resumeWindowsPrecutoverRecord(f.config, previous, f.input)).toThrow(
      /no longer matches/,
    );
    expect(() =>
      resumeWindowsPrecutoverRecord(
        f.config,
        { ...previous, recoveryFrom: "legacy_stopping" },
        { ...f.input, baseline: { ...f.input.baseline, sha256: "d".repeat(64) } },
      ),
    ).toThrow();
    expect(readNativeMigrationRecord(f.config)).toEqual(previous);
  } finally {
    f.cleanup();
  }
}, 30_000);

test.each([false, true])(
  "one continuation retains both failures and cannot be consumed twice (restored %s)",
  (restored) => {
    const f = windowsRetryFixture();
    try {
      const first = createNativeMigrationRecord(f.config, f.input);
      first.advance("legacy_stopping");
      first.advance("recovery_required");
      first.close();
      const early = readNativeMigrationRecord(f.config);
      const retry = resumeWindowsPrecutoverRecord(f.config, early, f.input);
      for (const phase of [
        "legacy_stopping",
        "legacy_stopped",
        "trial_starting",
        "trial_stopping",
        "trial_stopped",
        "legacy_restoring",
        "recovery_required",
      ] as const)
        retry.advance(phase);
      retry.close();
      const later = readNativeMigrationRecord(f.config);
      expect(() =>
        resumeWindowsDisabledOriginalRecord(f.config, later, f.input, {
          restoredDefinition: "changed",
        }),
      ).toThrow(/no longer matches/);
      const resume = resumeWindowsDisabledOriginalRecord(
        f.config,
        later,
        f.input,
        restored ? { restoredDefinition: f.input.legacy.definition } : "9".repeat(64),
      );
      expect(readNativeMigrationRecord(f.config).phase).toBe("preserved");
      for (const phase of [
        "legacy_stopping",
        "legacy_stopped",
        "trial_starting",
        "trial_stopping",
        "trial_stopped",
        "legacy_restoring",
        "recovery_required",
      ] as const)
        resume.advance(phase);
      resume.close();
      const db = new DatabaseSync(join(f.root, "migration", "recovery.db"), { readOnly: true });
      try {
        expect(
          JSON.parse(
            String(
              db.prepare("SELECT previous_state FROM windows_precutover_retry").get()
                ?.previous_state,
            ),
          ),
        ).toEqual(early);
        const archived = db
          .prepare(
            "SELECT previous_state, disabled_definition_sha256, restored_definition_sha256 FROM windows_disabled_original_recovery",
          )
          .get();
        expect(JSON.parse(String(archived?.previous_state))).toEqual(later);
        expect(archived?.disabled_definition_sha256).toBe(restored ? null : "9".repeat(64));
        expect(archived?.restored_definition_sha256).toBe(
          restored ? f.input.legacy.definitionSha256 : null,
        );
      } finally {
        db.close();
      }
      expect(() =>
        resumeWindowsDisabledOriginalRecord(f.config, later, f.input, "9".repeat(64)),
      ).toThrow();
      expect(readNativeMigrationRecord(f.config)).toEqual(later);
      const repair = () =>
        resumeWindowsDisabledOriginalRecord(f.config, later, f.input, "9".repeat(64), true);
      if (!restored) expect(repair).toThrow(/matching restored-task history/);
      else {
        expect(() =>
          resumeWindowsDisabledOriginalRecord(
            f.config,
            later,
            f.input,
            { restoredDefinition: f.input.legacy.definition },
            true,
          ),
        ).toThrow();
        const repaired = repair();
        for (const phase of [
          "legacy_stopping",
          "legacy_stopped",
          "trial_starting",
          "trial_stopping",
          "trial_stopped",
          "legacy_restoring",
          "recovery_required",
        ] as const)
          repaired.advance(phase);
        repaired.close();
        expect(repair).toThrow(/already exists/);
        expect(readNativeMigrationRecord(f.config)).toEqual(later);
      }
    } finally {
      f.cleanup();
    }
  },
  30_000,
);
test("disabled-original continuation refuses missing first retry history, changed digest and wrong phase", () => {
  const f = windowsRetryFixture();
  try {
    const first = createNativeMigrationRecord(f.config, f.input);
    first.advance("legacy_stopping");
    first.advance("recovery_required");
    first.close();
    const early = readNativeMigrationRecord(f.config);
    expect(() =>
      resumeWindowsDisabledOriginalRecord(f.config, early, f.input, "9".repeat(64)),
    ).toThrow(/no longer matches/);
    const retry = resumeWindowsPrecutoverRecord(f.config, early, f.input);
    for (const phase of [
      "legacy_stopping",
      "legacy_stopped",
      "trial_starting",
      "trial_stopping",
      "trial_stopped",
      "legacy_restoring",
      "recovery_required",
    ] as const)
      retry.advance(phase);
    retry.close();
    const later = readNativeMigrationRecord(f.config);
    expect(() =>
      resumeWindowsDisabledOriginalRecord(
        f.config,
        later,
        f.input,
        f.input.legacy.definitionSha256,
      ),
    ).toThrow(/no longer matches/);
    expect(() =>
      resumeWindowsDisabledOriginalRecord(
        f.config,
        later,
        { ...f.input, baseline: { ...f.input.baseline, sha256: "8".repeat(64) } },
        "9".repeat(64),
      ),
    ).toThrow(/no longer matches/);
    const db = new DatabaseSync(join(f.root, "migration", "recovery.db"));
    db.exec("DROP TABLE windows_precutover_retry");
    db.close();
    expect(() =>
      resumeWindowsDisabledOriginalRecord(f.config, later, f.input, "9".repeat(64)),
    ).toThrow();
    expect(readNativeMigrationRecord(f.config)).toEqual(later);
  } finally {
    f.cleanup();
  }
}, 30_000);
