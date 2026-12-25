import type { NativeRecovery } from "./agent-supervisor-store.js";
import { createHash } from "node:crypto";
import { stageAutomaticRuntime } from "./agent-runtime-release.js";
import { automaticUpdateEnabled } from "./agent-auto-update-preference.js";
import type { NativeContainment } from "./agent-systemd-containment.js";
import { openLocalRuntimeDriver } from "./agent-local-runtime-driver.js";
import { RuntimePreparationError, RuntimeSupervisor } from "./agent-update-supervisor.js";
import type { StagedReference } from "./agent-update-journal.js";
import type { SupervisorVerification } from "./agent-supervisor-attestation-cache.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  retryableTransportExitCode,
  RuntimeTransportExitError,
  type RuntimeExit,
} from "./agent-runtime-exit.js";
import { ReleaseSourceUnavailableError } from "./agent-update-http.js";

export interface SupervisorService {
  start(): Promise<void>;
  waitForExit(signal: AbortSignal): Promise<RuntimeExit | null>;
  stop(): Promise<"busy" | "stopped">;
}
type ServiceState = "connecting" | "ready" | "retrying" | "draining" | "stopped";

export interface AutomaticUpdateCycle {
  intervalMs: number;
  check(signal: AbortSignal): Promise<void>;
  requestEarlyCheck?: (() => void) | undefined;
}

/** Stable per-device spacing reduces synchronized requests; consecutive
 * preparation failures back off without changing the selected runtime. */
export function createAutomaticUpdateCycle(
  deviceId: string,
  check: (signal: AbortSignal) => Promise<"normal" | "retry" | "busy">,
  intervalMs?: number,
): AutomaticUpdateCycle {
  const base =
    intervalMs ??
    900_000 + (createHash("sha256").update(deviceId).digest().readUInt32BE(0) % 300_000);
  const cap = intervalMs === undefined ? 3_600_000 : base * 4;
  let delayMs = base;
  let earlyRequested = false;
  return {
    get intervalMs() {
      return earlyRequested ? Math.min(delayMs, 5_000) : delayMs;
    },
    requestEarlyCheck() {
      earlyRequested = true;
    },
    async check(signal) {
      earlyRequested = false;
      if (signal.aborted) return;
      const outcome = await check(signal);
      if (signal.aborted) return;
      if (outcome === "busy") delayMs = Math.min(base, 300_000);
      else delayMs = outcome === "retry" ? Math.min(Math.max(base, delayMs) * 2, cap) : base;
    },
  };
}

async function observeConnected(
  service: SupervisorService,
  signal: AbortSignal,
  updates?: AutomaticUpdateCycle,
): Promise<RuntimeExit | null> {
  if (!updates) return service.waitForExit(signal);
  while (!signal.aborted) {
    // A timeout releases the supervisor's exclusive observation before checking
    // or activating a candidate; no concurrent stop/update operation is allowed.
    const tick = AbortSignal.timeout(updates.intervalMs);
    const exit = await service.waitForExit(AbortSignal.any([signal, tick]));
    if (exit !== null || signal.aborted) return exit;
    await updates.check(signal);
  }
  return null;
}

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

/** Preparation verifies the release online before anything is launched. */
function isReleaseSourceUnavailable(error: unknown): error is Error {
  return (
    error instanceof ReleaseSourceUnavailableError ||
    (error instanceof RuntimePreparationError &&
      error.cause instanceof ReleaseSourceUnavailableError)
  );
}

/** Foreground lifecycle for the confirmed selection only. Retry only an observed
 * transport exit or a release source that could not be reached before launch;
 * integrity, authentication and uncertain process failures are terminal.
 * The native owner must retain its lease until stop has succeeded.
 */
export async function runSupervisorService(
  service: SupervisorService,
  signal: AbortSignal,
  report: (state: ServiceState) => void,
  pause: (ms: number, signal: AbortSignal) => Promise<void> = pauseUntilAborted,
  updates?: AutomaticUpdateCycle,
): Promise<void> {
  let backoff = 1000;
  try {
    while (!signal.aborted) {
      report("connecting");
      try {
        await service.start();
        report("ready");
        updates?.requestEarlyCheck?.();
        const exit = await observeConnected(service, signal, updates);
        if (signal.aborted && exit === null) break;
        if (exit?.code !== retryableTransportExitCode || exit.signal !== null)
          throw new Error("Unexpected runtime exited; explicit recovery required");
      } catch (error) {
        if (error instanceof RuntimeTransportExitError) {
          // The child exited with the dedicated code; nothing else to report.
        } else if (isReleaseSourceUnavailable(error)) {
          process.stderr.write(`${error.message}\n`);
        } else {
          throw error;
        }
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

/** Only preparation errors are nonfatal. An uncertain activation/rollback
 * remains terminal so the native owner never reports false readiness. */
export async function checkAutomaticUpdate(
  supervisor: Pick<RuntimeSupervisor, "update">,
  read: () => ReturnType<import("./agent-update-journal.js").RuntimeUpdateJournal["read"]>,
  isEnabled: () => boolean,
  stage: (version: string, failed: StagedReference | undefined) => Promise<StagedReference | null>,
  signal: AbortSignal,
  report: (message: string) => void,
): Promise<"normal" | "retry" | "busy"> {
  let candidate: StagedReference | null;
  try {
    if (signal.aborted || !isEnabled()) return "normal";
    const state = read();
    if (state.pending) throw new Error("Pending update requires recovery");
    const failure = state.failure?.reason === "busy" ? undefined : state.failure?.candidate;
    candidate = await stage(state.active.version, failure);
    if (!candidate || signal.aborted || !isEnabled()) return "normal";
  } catch {
    report("Update check failed; current runtime retained");
    return "retry";
  }
  report("Applying verified update " + candidate.version);
  try {
    const outcome = await supervisor.update(candidate);
    report(
      outcome === "deferred"
        ? `Update deferred while busy (${candidate.version}); running work untouched`
        : "Update " + outcome + " " + candidate.version,
    );
    return outcome === "deferred" ? "busy" : "normal";
  } catch (error) {
    if (!(error instanceof RuntimePreparationError)) throw error;
    report("Update preparation failed; current runtime retained");
    return "retry";
  }
}

interface LocalSupervisorOptions {
  configPath: string;
  deviceId: string;
  baseline: StagedReference;
  verification?: SupervisorVerification;
  containment?: NativeContainment;
  recovery?: NativeRecovery;
  signal: AbortSignal;
  report: (state: ServiceState) => void;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  updateReport?: (message: string) => void;
  updateIntervalMs?: number;
  updateFetcher?: typeof fetch;
}

/** Opening the store verifies the selected release, so a service that starts
 * without network waits here. A failed open releases its lease, except during an
 * explicit recovery, which therefore stays a single attempt.
 */
async function openDriverWhenReachable(options: LocalSupervisorOptions) {
  const pause = options.pause ?? pauseUntilAborted;
  let backoff = 1000;
  while (!options.signal.aborted) {
    try {
      return await openLocalRuntimeDriver(
        options.configPath,
        options.deviceId,
        options.baseline,
        options.verification,
        options.containment,
        options.recovery,
      );
    } catch (error) {
      if (options.recovery || !isReleaseSourceUnavailable(error)) throw error;
      process.stderr.write(`${error.message}\n`);
      options.report("retrying");
      await pause(backoff, options.signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
  return null;
}

/** Internal service entrypoint for an already staged and verified enrollment.
 * Native migration must prove the legacy service has stopped before invoking it.
 * A failed close leaves the persistent lease in place for explicit recovery.
 */
export async function runLocalSupervisor(options: LocalSupervisorOptions): Promise<void> {
  const driver = await openDriverWhenReachable(options);
  if (!driver) {
    options.report("stopped");
    return;
  }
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
      options.containment && !driver.offline
        ? createAutomaticUpdateCycle(
            driver.enrollment.deviceId,
            (signal) =>
              checkAutomaticUpdate(
                supervisor,
                () => driver.journal.read(),
                () => automaticUpdateEnabled(options.configPath),
                async (version, failed) => {
                  const staged = await stageAutomaticRuntime(
                    options.configPath,
                    version,
                    failed,
                    driver.enrollment.deviceId,
                    options.updateFetcher ?? fetch,
                    driver.verify,
                  );
                  return staged
                    ? {
                        kind: "staged",
                        version: staged.version,
                        sha256: staged.sha256,
                        sourceSha: staged.sourceSha,
                      }
                    : null;
                },
                signal,
                options.updateReport ??
                  ((message) => process.stdout.write("Supervisor update: " + message + "\n")),
              ),
            options.updateIntervalMs,
          )
        : undefined,
    );
  } finally {
    // A leftover here would keep the lease and block the next start.
    await driver.settle();
    driver.close();
  }
  options.report("stopped");
}
