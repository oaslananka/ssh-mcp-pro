import { randomToken } from "./crypto.js";
import {
  retryableTransportExitCode,
  RuntimeTransportExitError,
  type RuntimeExit,
} from "./agent-runtime-exit.js";
import { AgentReadyTracker } from "./agent-ready-proof.js";
import type {
  RuntimeUpdateJournal,
  RuntimeReference,
  StagedReference,
} from "./agent-update-journal.js";

export interface RuntimeProcess {
  /** Must resolve with the server proof or reject on exit/timeout. */
  ready(): Promise<unknown>;
  waitForExit(signal: AbortSignal): Promise<RuntimeExit | null>;
  /** "busy" leaves the process running; "stopped" requires observed exit. */
  drainAndStop(mode?: "update" | "shutdown"): Promise<"busy" | "stopped">;
}

interface PreparedRuntime {
  reference: RuntimeReference;
  /** Must return a handle to every launched process, or throw before spawning. */
  launch(helloNonce: string): RuntimeProcess | Promise<RuntimeProcess>;
}

export class RuntimePreparationError extends Error {}

export interface RuntimeDriver {
  /** Acquire and retain exclusive native service ownership, including orphan recovery. */
  ensureExclusive(): Promise<void>;
  /** Independently verify and pin the runnable artifact; no arbitrary command strings. */
  prepare(reference: RuntimeReference): Promise<PreparedRuntime>;
}

function sameReference(a: RuntimeReference, b: RuntimeReference): boolean {
  if (a.kind !== b.kind || a.version !== b.version) return false;
  return (
    a.kind === "legacy" ||
    (b.kind === "staged" && a.sha256 === b.sha256 && a.sourceSha === b.sourceSha)
  );
}

/** Transition coordinator. The native driver owns actual process lifetime, exclusive
 * service ownership and artifact verification. No service migration is exposed here. */
export class RuntimeSupervisor {
  private current: RuntimeProcess | undefined;
  private busy = false;
  private confirmed = false;
  constructor(
    private readonly journal: RuntimeUpdateJournal,
    private readonly driver: RuntimeDriver,
    private readonly deviceId: string,
    private readonly controlPlaneKey: string,
  ) {}

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("Supervisor operation already in progress");
    this.busy = true;
    try {
      return await operation();
    } finally {
      this.busy = false;
    }
  }

  private async prepare(reference: RuntimeReference): Promise<PreparedRuntime> {
    const prepared = await this.driver.prepare(reference);
    if (!sameReference(reference, prepared.reference))
      throw new Error("Prepared runtime identity mismatch");
    return prepared;
  }

  private async launch(prepared: PreparedRuntime): Promise<void> {
    if (this.current) throw new Error("Previous runtime has not exited");
    const nonce = randomToken(32);
    this.current = await prepared.launch(nonce);
    const tracker = new AgentReadyTracker(this.controlPlaneKey);
    tracker.recordHello({
      type: "agent.hello",
      agent_id: this.deviceId,
      nonce,
      agent_version: prepared.reference.version,
      timestamp: new Date().toISOString(),
      capabilities: [],
      host: { hostname: "supervised", os: "unknown", arch: "unknown", platform: "unknown" },
      signature: "",
    });
    try {
      if (tracker.accept(await this.current.ready()) !== "verified")
        throw new Error("Runtime readiness proof did not authenticate");
    } catch (error) {
      // The adapter raises this only after observing exit with the dedicated code.
      if (error instanceof RuntimeTransportExitError) {
        this.current = undefined;
        this.confirmed = false;
      }
      throw error;
    }
  }

  private async stopCurrent(mode: "update" | "shutdown" = "update"): Promise<"busy" | "stopped"> {
    if (!this.current) return "stopped";
    const result = await this.current.drainAndStop(mode);
    if (result === "stopped") {
      this.current = undefined;
      this.confirmed = false;
    }
    return result;
  }

  async start(): Promise<void> {
    return this.exclusive(async () => {
      if (this.current) throw new Error("Runtime already running");
      await this.driver.ensureExclusive();
      const state = this.journal.read();
      await this.launch(await this.prepare(state.active));
      if (state.pending) this.journal.abort(state.pending.id, "interrupted");
      this.confirmed = true;
    });
  }

  async waitForExit(signal: AbortSignal): Promise<RuntimeExit | null> {
    return this.exclusive(async () => {
      if (!this.current || !this.confirmed) throw new Error("No confirmed runtime is running");
      const exit = await this.current.waitForExit(signal);
      if (exit !== null) {
        this.current = undefined;
        this.confirmed = false;
      }
      return exit;
    });
  }

  async stop(): Promise<"busy" | "stopped"> {
    return this.exclusive(() => this.stopCurrent("shutdown"));
  }

  async update(candidate: StagedReference): Promise<"updated" | "rolled_back" | "deferred"> {
    return this.exclusive(async () => {
      if (!this.current || !this.confirmed) throw new Error("No confirmed runtime is running");
      const state = this.journal.read();
      if (state.pending) throw new Error("Interrupted transition requires recovery");
      // Prepare both artifacts before interrupting the current process.
      const previous = await this.prepare(state.active);
      const next = await this.prepare(candidate);
      // Preparation may take time. Recheck the authenticated process before interruption.
      const exit = await this.current.waitForExit(AbortSignal.timeout(1));
      if (exit !== null) {
        this.current = undefined;
        this.confirmed = false;
        if (exit.code === retryableTransportExitCode && exit.signal === null)
          throw new RuntimeTransportExitError();
        throw new Error("Runtime exited during update preparation; explicit recovery required");
      }
      const attempt = this.journal.begin(candidate);
      if ((await this.stopCurrent()) === "busy") {
        this.journal.abort(attempt.id, "busy");
        return "deferred";
      }
      try {
        await this.launch(next);
      } catch {
        if ((await this.stopCurrent()) !== "stopped")
          throw new Error("Trial process has not exited; rollback blocked");
        // Do not report success until the restored runtime authenticates.
        await this.launch(previous);
        this.journal.abort(attempt.id, "failed");
        this.confirmed = true;
        return "rolled_back";
      }
      this.journal.confirm(attempt.id, candidate);
      this.confirmed = true;
      return "updated";
    });
  }
}
