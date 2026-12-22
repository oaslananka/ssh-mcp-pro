import type { NativeContainment } from "./agent-systemd-containment.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { fork, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import {
  openSupervisorStore,
  verifyStagedReference,
  type NativeRecovery,
} from "./agent-supervisor-store.js";
import { inspectStagedRuntime } from "./agent-update-stage.js";
import type { SupervisorVerification } from "./agent-supervisor-attestation-cache.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import { IpcRuntimeProcess } from "./agent-supervised-process.js";
import { RuntimePreparationError, type RuntimeDriver } from "./agent-update-supervisor.js";
import type { RuntimeUpdateJournal } from "./agent-update-journal.js";
import type { StagedReference } from "./agent-update-journal.js";

function hasNotExited(child: ChildProcess | undefined): boolean {
  return !!child && child.exitCode === null && child.signalCode === null;
}

function runtimeEnvironment(configPath: string, nonce: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return { ...env, SSHAUTOMATOR_AGENT_CONFIG: configPath, SSHAUTOMATOR_SUPERVISOR_NONCE: nonce };
}

/** Concrete local child driver. Only staged references are accepted: migration
 * from an existing npm service and native orphan containment are separate.
 * The durable lease remains after a crash until explicit native recovery.
 */
export async function openLocalRuntimeDriver(
  configPath: string,
  deviceId: string,
  baseline: StagedReference,
  verification: SupervisorVerification = { mode: "online" },
  containment?: NativeContainment,
  recovery?: NativeRecovery,
): Promise<
  RuntimeDriver & {
    journal: RuntimeUpdateJournal;
    verify: typeof import("./agent-update-attestation.js").verifyPublicReleaseAttestation;
    offline: boolean;
    enrollment: ReturnType<typeof readSupervisorEnrollment>;
    settle(): Promise<void>;
    close(): void;
  }
> {
  containment?.assertIdle();
  const config = resolve(configPath);
  const store = await openSupervisorStore(
    config,
    deviceId,
    baseline,
    verification,
    containment?.leaseIdentity?.(),
    recovery,
  );
  let child: ChildProcess | undefined;
  let launching = false;
  let closed = false;
  function assertIdle(): void {
    if (closed) throw new Error("Local supervisor is closed");
    store.assertOwned();
    if (launching || hasNotExited(child)) throw new Error("A local runtime is still running");
  }
  const driver: RuntimeDriver = {
    async ensureExclusive() {
      assertIdle();
      await containment?.settle?.();
      containment?.assertIdle();
    },
    async prepare(reference) {
      if (closed) throw new Error("Local supervisor is closed");
      store.assertOwned();
      if (reference.kind !== "staged")
        throw new Error("Legacy runtime requires an explicit native migration");
      if (store.offline) {
        const active = store.journal.read().active;
        if (
          active.kind !== "staged" ||
          active.version !== reference.version ||
          active.sha256 !== reference.sha256 ||
          active.sourceSha !== reference.sourceSha
        )
          throw new Error("Offline recovery only permits the recorded active runtime");
      }
      let stage: Awaited<ReturnType<typeof verifyStagedReference>>;
      try {
        stage = await verifyStagedReference(config, reference, store.verify);
      } catch (error) {
        throw new RuntimePreparationError(
          error instanceof Error ? error.message : "Runtime preparation failed",
          { cause: error },
        );
      }
      store.assertOwned();
      return {
        reference,
        async launch(nonce) {
          assertIdle();
          launching = true;
          try {
            if (!/^[A-Za-z0-9_-]{43}$/u.test(nonce))
              throw new Error("Invalid supervisor challenge");
            assertPrivateSupervisorPaths([
              { path: dirname(config), kind: "directory" },
              { path: config, kind: "file" },
              { path: dirname(stage.runtimePath), kind: "directory" },
              { path: stage.runtimePath, kind: "file" },
            ]);
            if (
              readSupervisorEnrollment(config, deviceId).fingerprint !==
              store.enrollment.fingerprint
            )
              throw new Error("Supervisor enrollment identity changed");
            const actual = await inspectStagedRuntime(config, reference.version, true);
            if (
              actual.sha256 !== reference.sha256 ||
              actual.sourceSha !== reference.sourceSha ||
              actual.runtimePath !== stage.runtimePath
            )
              throw new Error("Prepared runtime integrity or identity changed");
            await containment?.settle?.();
            store.assertOwned();
            containment?.assertIdle();
            child = fork(stage.runtimePath, ["run"], {
              execPath: process.execPath,
              execArgv: [],
              cwd: dirname(config),
              env: runtimeEnvironment(config, nonce),
              stdio: ["ignore", "inherit", "inherit", "ipc"],
              windowsHide: true,
            });
            return IpcRuntimeProcess.observe(child);
          } finally {
            launching = false;
          }
        },
      };
    },
  };
  return {
    ...driver,
    journal: store.journal,
    verify: store.verify,
    offline: store.offline,
    enrollment: store.enrollment,
    async settle() {
      assertIdle();
      await containment?.settle?.();
    },
    close() {
      assertIdle();
      containment?.assertRelease();
      store.close();
      closed = true;
    },
  };
}
