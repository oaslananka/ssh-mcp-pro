import type { NativeContainment } from "./agent-systemd-containment.js";
import { openLocalRuntimeDriver } from "./agent-local-runtime-driver.js";
import { RuntimeSupervisor } from "./agent-update-supervisor.js";
import type { StagedReference } from "./agent-update-journal.js";
import type { SupervisorVerification } from "./agent-supervisor-attestation-cache.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  retryableTransportExitCode,
  RuntimeTransportExitError,
  type RuntimeExit,
} from "./agent-runtime-exit.js";

export interface SupervisorService {
  start(): Promise<void>;
  waitForExit(signal: AbortSignal): Promise<RuntimeExit | null>;
  stop(): Promise<"busy" | "stopped">;
}
type ServiceState = "connecting" | "ready" | "retrying" | "draining" | "stopped";

async function pauseUntilAborted(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

async function stopService(
  service: SupervisorService,
  report: (state: ServiceState) => void,
): Promise<void> {
  while ((await service.stop()) === "busy") {
    report("draining");
    await delay(250);
  }
}

/** Foreground lifecycle for the confirmed selection only. Retry only an observed
 * transport exit; integrity, authentication and uncertain process failures are
 * terminal. The native owner must retain its lease until stop has succeeded.
 */
export async function runSupervisorService(
  service: SupervisorService,
  signal: AbortSignal,
  report: (state: ServiceState) => void,
  pause: (ms: number, signal: AbortSignal) => Promise<void> = pauseUntilAborted,
): Promise<void> {
  let backoff = 1000;
  try {
    while (!signal.aborted) {
      report("connecting");
      try {
        await service.start();
        report("ready");
        const exit = await service.waitForExit(signal);
        if (signal.aborted && exit === null) break;
        if (exit?.code !== retryableTransportExitCode || exit.signal !== null)
          throw new Error("Unexpected runtime exited; explicit recovery required");
      } catch (error) {
        if (!(error instanceof RuntimeTransportExitError)) throw error;
      }
      if (signal.aborted) break;
      report("retrying");
      await pause(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  } finally {
    await stopService(service, report);
  }
  report("stopped");
}

interface LocalSupervisorOptions {
  configPath: string;
  deviceId: string;
  baseline: StagedReference;
  verification?: SupervisorVerification;
  containment?: NativeContainment;
  signal: AbortSignal;
  report: (state: ServiceState) => void;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Internal service entrypoint for an already staged and verified enrollment.
 * Native migration must prove the legacy service has stopped before invoking it.
 * A failed close leaves the persistent lease in place for explicit recovery.
 */
export async function runLocalSupervisor(options: LocalSupervisorOptions): Promise<void> {
  const driver = await openLocalRuntimeDriver(
    options.configPath,
    options.deviceId,
    options.baseline,
    options.verification,
    options.containment,
  );
  try {
    const supervisor = new RuntimeSupervisor(
      driver.journal,
      driver,
      driver.enrollment.deviceId,
      driver.enrollment.controlPlanePublicKeyPem,
    );
    await runSupervisorService(
      supervisor,
      options.signal,
      (state) => {
        if (state !== "stopped") options.report(state);
      },
      options.pause,
    );
  } finally {
    driver.close();
  }
  options.report("stopped");
}
