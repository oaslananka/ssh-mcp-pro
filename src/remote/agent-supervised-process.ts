import type { ChildProcess } from "node:child_process";
import type { RuntimeProcess } from "./agent-update-supervisor.js";
import {
  retryableTransportExitCode,
  RuntimeTransportExitError,
  type RuntimeExit,
} from "./agent-runtime-exit.js";

function hasType(message: unknown, type: string): message is Record<string, unknown> {
  return !!message && typeof message === "object" && "type" in message && message.type === type;
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChild<T>(
  child: ChildProcess,
  timeoutMs: number,
  messageResult: (message: unknown) => T | undefined,
  exitResult: () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onMessage = (message: unknown) => {
      const value = messageResult(message);
      if (value !== undefined) {
        cleanup();
        resolve(value);
      }
    };
    const onExit = () => {
      cleanup();
      try {
        resolve(exitResult());
      } catch (error) {
        reject(error);
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error("Supervised process error"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Supervised process timed out"));
    }, timeoutMs);
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    if (exited(child)) onExit();
  });
}

function observeExit(child: ChildProcess): Promise<RuntimeExit> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      child.off("exit", finish);
      child.off("error", failure);
      resolve({ code: child.exitCode, signal: child.signalCode });
    };
    const failure = () => {
      child.off("exit", finish);
      child.off("error", failure);
      reject(new Error("Supervised process exit is uncertain"));
    };
    child.once("exit", finish);
    child.once("error", failure);
    if (exited(child)) finish();
  });
}

/** Adapts an already spawned, trusted child. Native service containment and
 * verified executable selection are the responsibility of the driver. */
export class IpcRuntimeProcess implements RuntimeProcess {
  private constructor(
    private readonly child: ChildProcess,
    private readonly timeoutMs: number,
    private readonly readiness: Promise<unknown>,
    private readonly exit: Promise<RuntimeExit>,
  ) {}

  static observe(child: ChildProcess, timeoutMs = 30_000): IpcRuntimeProcess {
    const exit = observeExit(child);
    void exit.catch(() => undefined);
    const readiness = waitForChild(
      child,
      timeoutMs,
      (message) => (hasType(message, "supervisor.ready") ? message.proof : undefined),
      () => {
        if (child.exitCode === retryableTransportExitCode && child.signalCode === null)
          throw new RuntimeTransportExitError();
        throw new Error("Runtime exited before readiness");
      },
    );
    void readiness.catch(() => undefined);
    return new IpcRuntimeProcess(child, timeoutMs, readiness, exit);
  }
  ready(): Promise<unknown> {
    return this.readiness;
  }
  waitForExit(signal: AbortSignal): Promise<RuntimeExit | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const abort = () => resolve(null);
      signal.addEventListener("abort", abort, { once: true });
      void this.exit
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  async drainAndStop(mode: "update" | "shutdown" = "update"): Promise<"busy" | "stopped"> {
    if (exited(this.child)) return "stopped";
    if (!this.child.connected) throw new Error("Runtime IPC unavailable; exit is uncertain");
    const result = waitForChild<"busy" | "stopped">(
      this.child,
      this.timeoutMs,
      (message) => (hasType(message, "supervisor.busy") ? "busy" : undefined),
      () => "stopped",
    );
    void result.catch(() => undefined);
    this.child.send({ type: mode === "shutdown" ? "supervisor.shutdown" : "supervisor.drain" });
    return result;
  }
}
