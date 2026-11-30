import { migrateNativeService } from "./agent-native-migration.js";
import type { MigrationPhase } from "./agent-native-migration-record.js";
import type { WindowsTaskAction } from "./agent-windows-install.js";

export interface WindowsMaintenance {
  preflight(): Promise<void>;
  preserve(): Promise<void>;
  advance(phase: MigrationPhase): Promise<void>;
  stop(action: WindowsTaskAction): Promise<void>;
  assertStopped(): Promise<void>;
  select(expected: WindowsTaskAction, action: WindowsTaskAction): Promise<void>;
  start(action: WindowsTaskAction): Promise<void>;
  confirmTrial(): Promise<void>;
  confirmFallback(): Promise<void>;
  verifyTrial(): Promise<void>;
  verifyFallback(): Promise<void>;
  commit(): Promise<void>;
  selected(): WindowsTaskAction;
}
function same(a: WindowsTaskAction, b: WindowsTaskAction): boolean {
  return a.execute === b.execute && a.arguments === b.arguments;
}
function selectedForRecovery(
  driver: WindowsMaintenance,
  legacy: WindowsTaskAction,
  trial: WindowsTaskAction,
): WindowsTaskAction {
  const selected = driver.selected();
  if (!same(selected, legacy) && !same(selected, trial))
    throw new Error("Unexpected native task action");
  return selected;
}
/** Reuse the durable native migration transaction; never restore an arbitrary
 * original command. The independently reconstructed fallback is the only
 * permitted rollback selection. */
export function runWindowsMaintenance(
  driver: WindowsMaintenance,
  legacy: WindowsTaskAction,
  trial: WindowsTaskAction,
  fallback: WindowsTaskAction,
) {
  return migrateNativeService({
    preflight: () => driver.preflight(),
    preserveLegacy: () => driver.preserve(),
    recordPhase: (phase) => driver.advance(phase),
    async stopLegacy() {
      await driver.verifyFallback();
      await driver.verifyTrial();
      await driver.stop(legacy);
    },
    assertLegacyStopped: () => driver.assertStopped(),
    async startTrial() {
      await driver.assertStopped();
      await driver.verifyTrial();
      await driver.select(legacy, trial);
      await driver.start(trial);
    },
    confirmTrial: () => driver.confirmTrial(),
    commit: () => driver.commit(),
    stopTrial: () => driver.stop(selectedForRecovery(driver, legacy, trial)),
    assertTrialStopped: () => driver.assertStopped(),
    async restoreLegacy() {
      await driver.verifyFallback();
      await driver.select(selectedForRecovery(driver, legacy, trial), fallback);
      await driver.assertStopped();
      await driver.start(fallback);
    },
    confirmLegacy: () => driver.confirmFallback(),
    recordRecoveryRequired: () => driver.advance("recovery_required"),
  });
}
