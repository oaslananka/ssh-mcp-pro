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

// Only fixed operation labels cross this diagnostic boundary. Native exception
// strings can contain command arguments, paths, environment or credentials.
class NativeMigrationStepError extends Error {}

export async function migrationStep<T>(step: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const nested = error instanceof NativeMigrationStepError ? "/" + error.message : "";
    throw new NativeMigrationStepError(step + nested);
  }
}

function failureStep(error: unknown): string {
  return error instanceof NativeMigrationStepError ? error.message : "unknown";
}

async function recoveryError(
  driver: NativeMigration,
  failure: unknown,
  trialFailure?: unknown,
): Promise<Error> {
  const detail =
    "; failed operation: " +
    failureStep(failure) +
    (trialFailure === undefined ? "" : "; initial trial failure: " + failureStep(trialFailure));
  try {
    await driver.recordRecoveryRequired();
  } catch {
    return new Error(
      "Native migration requires explicit recovery; recovery record could not be confirmed" +
        detail,
    );
  }
  return new Error("Native migration requires explicit recovery" + detail);
}

async function rollback(driver: NativeMigration, trialFailure: unknown): Promise<"rolled_back"> {
  try {
    // A launch command can fail after creating a process. Stop and prove
    // the whole trial is absent even if startTrial itself rejected.
    await migrationStep("record-trial-stopping", () => driver.recordPhase("trial_stopping"));
    await migrationStep("stop-trial", () => driver.stopTrial());
    await migrationStep("prove-trial-stopped", () => driver.assertTrialStopped());
    await migrationStep("record-trial-stopped", () => driver.recordPhase("trial_stopped"));
    await migrationStep("record-legacy-restoring", () => driver.recordPhase("legacy_restoring"));
    await migrationStep("restore-legacy", () => driver.restoreLegacy());
    await migrationStep("confirm-legacy", () => driver.confirmLegacy());
    await migrationStep("record-rolled-back", () => driver.recordPhase("rolled_back"));
    return "rolled_back";
  } catch (error) {
    throw await recoveryError(driver, error, trialFailure);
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
    await migrationStep("record-legacy-stopping", () => driver.recordPhase("legacy_stopping"));
    await migrationStep("stop-legacy", () => driver.stopLegacy());
    await migrationStep("prove-legacy-stopped", () => driver.assertLegacyStopped());
    await migrationStep("record-legacy-stopped", () => driver.recordPhase("legacy_stopped"));
    await migrationStep("record-trial-starting", () => driver.recordPhase("trial_starting"));
  } catch (error) {
    throw await recoveryError(driver, error);
  }
  try {
    await migrationStep("start-trial", () => driver.startTrial());
    await migrationStep("confirm-trial", () => driver.confirmTrial());
  } catch (error) {
    return rollback(driver, error);
  }
  try {
    await migrationStep("record-trial-ready", () => driver.recordPhase("trial_ready"));
    await migrationStep("record-committing", () => driver.recordPhase("committing"));
    await migrationStep("commit", () => driver.commit());
    await migrationStep("record-committed", () => driver.recordPhase("committed"));
    return "migrated";
  } catch (error) {
    // The durable commit may already have succeeded. Do not blindly undo it.
    throw await recoveryError(driver, error);
  }
}
