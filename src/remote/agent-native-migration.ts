import type { MigrationPhase } from "./agent-native-migration-record.js";

/**
 * Native cutover ordering. The platform adapter must retain exclusive ownership
 * throughout the transaction and durably preserve the exact original service,
 * runnable artifact, enrollment binding and recovery state before mutation.
 * It must prove process exit, not infer it from a task status or PID alone.
 */
export interface NativeMigration {
  preflight(): Promise<void>;
  preserveLegacy(): Promise<void>;
  recordPhase(phase: MigrationPhase): Promise<void>;
  stopLegacy(): Promise<void>;
  assertLegacyStopped(): Promise<void>;
  startTrial(): Promise<void>;
  /** Verify fresh signed readiness for the selected staged artifact and enrollment. */
  confirmTrial(): Promise<void>;
  /** Durably finalize the selection; a failed commit may have taken effect. */
  commit(): Promise<void>;
  stopTrial(): Promise<void>;
  assertTrialStopped(): Promise<void>;
  restoreLegacy(): Promise<void>;
  /** Establish restored service readiness, not merely a successful start command. */
  confirmLegacy(): Promise<void>;
  recordRecoveryRequired(): Promise<void>;
}

async function recoveryRequired(driver: NativeMigration): Promise<never> {
  try {
    await driver.recordRecoveryRequired();
  } catch {
    throw new Error(
      "Native migration requires explicit recovery; recovery record could not be confirmed",
    );
  }
  throw new Error("Native migration requires explicit recovery");
}

async function rollback(driver: NativeMigration): Promise<"rolled_back"> {
  try {
    // A launch command can fail after creating a process. Stop and prove
    // the whole trial is absent even if startTrial itself rejected.
    await driver.recordPhase("trial_stopping");
    await driver.stopTrial();
    await driver.assertTrialStopped();
    await driver.recordPhase("trial_stopped");
    await driver.recordPhase("legacy_restoring");
    await driver.restoreLegacy();
    await driver.confirmLegacy();
    await driver.recordPhase("rolled_back");
    return "rolled_back";
  } catch {
    return recoveryRequired(driver);
  }
}

/** Internal coordinator only. No platform adapter is authorized by this type
 * to discover or stop arbitrary processes, nor to bypass provenance. */
export async function migrateNativeService(
  driver: NativeMigration,
): Promise<"migrated" | "rolled_back"> {
  await driver.preflight();
  await driver.preserveLegacy();
  try {
    await driver.recordPhase("legacy_stopping");
    await driver.stopLegacy();
    await driver.assertLegacyStopped();
    await driver.recordPhase("legacy_stopped");
    await driver.recordPhase("trial_starting");
  } catch {
    return recoveryRequired(driver);
  }
  try {
    await driver.startTrial();
    await driver.confirmTrial();
  } catch {
    return rollback(driver);
  }
  try {
    await driver.recordPhase("trial_ready");
    await driver.recordPhase("committing");
    await driver.commit();
    await driver.recordPhase("committed");
    return "migrated";
  } catch {
    // The durable commit may already have succeeded. Do not blindly undo it.
    return recoveryRequired(driver);
  }
}
