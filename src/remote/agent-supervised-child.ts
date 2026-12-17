import type { AgentActivityLog } from "./agent-activity-log.js";
import type { AgentReadyProof } from "./agent-ready-proof.js";

export interface AgentRuntimeState {
  supervised?: AgentRunControl;
  initialHelloNonce?: string;
  onVerifiedReady?: (proof: AgentReadyProof) => void;
  seenActions?: Map<string, number>;
  seenPolicyUpdateNonces?: Map<string, number>;
  activity?: AgentActivityLog;
  omitRuntimeHealth?: boolean;
}

export class AgentRunControl {
  private active = 0;
  private closing = false;
  private shutdownRequested = false;
  private shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  private shutdown: (() => void) | undefined;
  private hasManagedWork: (() => boolean) | undefined;
  attach(shutdown: () => void, hasManagedWork: () => boolean): void {
    this.shutdown = shutdown;
    this.hasManagedWork = hasManagedWork;
    this.finishRequestedDrain();
  }
  begin(): boolean {
    if (this.closing || this.shutdownRequested) return false;
    this.active++;
    return true;
  }
  finish(): void {
    this.active--;
    this.finishRequestedDrain();
  }
  drain(): boolean {
    if (this.closing) return true;
    if (!this.shutdown || this.active !== 0 || this.hasManagedWork?.()) return false;
    this.closing = true;
    this.dispose();
    this.shutdown();
    return true;
  }
  /** Parent loss is irreversible: never accept another action, but let accepted
   * work finish. Native containment still owns crash recovery and stale leases. */
  parentDisconnected(): void {
    this.requestShutdown();
  }

  requestShutdown(): boolean {
    this.shutdownRequested = true;
    this.finishRequestedDrain();
    return this.closing;
  }

  private finishRequestedDrain(): void {
    if (!this.shutdownRequested || this.closing || !this.shutdown || this.active !== 0) return;
    if (this.drain()) return;
    this.shutdownTimer ??= setTimeout(() => {
      this.shutdownTimer = undefined;
      this.finishRequestedDrain();
    }, 250);
  }

  dispose(): void {
    if (this.shutdownTimer) clearTimeout(this.shutdownTimer);
    this.shutdownTimer = undefined;
  }

  get draining(): boolean {
    return this.closing;
  }
}

function hasType(message: unknown, type: string): boolean {
  return !!message && typeof message === "object" && "type" in message && message.type === type;
}

/** Private parent/child IPC only; never exposed as a remote agent command. */
export async function runSupervisedChild(
  run: (state: AgentRuntimeState) => Promise<void>,
  nonce: string,
): Promise<void> {
  if (!process.send || !process.connected || !/^[A-Za-z0-9_-]{43}$/u.test(nonce))
    throw new Error("Supervised agent requires a private IPC channel and valid challenge");
  const control = new AgentRunControl();
  const receive = (message: unknown) => {
    if (hasType(message, "supervisor.shutdown")) {
      if (!control.requestShutdown()) process.send?.({ type: "supervisor.busy" });
      return;
    }
    if (hasType(message, "supervisor.drain") && !control.drain())
      process.send?.({ type: "supervisor.busy" });
  };
  const disconnect = () => {
    control.parentDisconnected();
    process.stdout.write("Supervisor disconnected; draining accepted work.\n");
  };
  process.on("message", receive);
  process.on("disconnect", disconnect);
  try {
    await run({
      supervised: control,
      initialHelloNonce: nonce,
      onVerifiedReady: (proof) => {
        if (process.connected) process.send?.({ type: "supervisor.ready", proof });
      },
    });
  } finally {
    control.dispose();
    process.off("message", receive);
    process.off("disconnect", disconnect);
    if (process.connected) process.disconnect?.();
  }
}
