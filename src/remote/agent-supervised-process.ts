import type { ChildProcess } from "node:child_process";
import type { RuntimeProcess } from "./agent-update-supervisor.js";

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

/** Adapts an already spawned, trusted child. Native service containment and
 * verified executable selection are the responsibility of the driver. */
export class IpcRuntimeProcess implements RuntimeProcess {
  private readonly readiness: Promise<unknown>;
  constructor(
    private readonly child: ChildProcess,
    private readonly timeoutMs = 30_000,
  ) {
    this.readiness = waitForChild(
      child,
      timeoutMs,
      (message) => (hasType(message, "supervisor.ready") ? message.proof : undefined),
      () => {
        throw new Error("Runtime exited before readiness");
      },
    );
    void this.readiness.catch(() => undefined);
  }
  ready(): Promise<unknown> {
    return this.readiness;
  }
  async drainAndStop(): Promise<"busy" | "stopped"> {
    if (exited(this.child)) return "stopped";
    if (!this.child.connected) throw new Error("Runtime IPC unavailable; exit is uncertain");
    const result = waitForChild<"busy" | "stopped">(
      this.child,
      this.timeoutMs,
      (message) => (hasType(message, "supervisor.busy") ? "busy" : undefined),
      () => "stopped",
    );
    void result.catch(() => undefined);
    this.child.send({ type: "supervisor.drain" });
    return result;
  }
}
