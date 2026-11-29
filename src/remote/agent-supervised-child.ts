import type { AgentReadyProof } from "./agent-ready-proof.js";

export interface AgentRuntimeState {
  supervised?: AgentRunControl;
  initialHelloNonce?: string;
  onVerifiedReady?: (proof: AgentReadyProof) => void;
  seenActions?: Map<string, number>;
  seenPolicyUpdateNonces?: Map<string, number>;
}

export class AgentRunControl {
  private active = 0;
  private closing = false;
  private shutdown: (() => void) | undefined;
  private hasManagedWork: (() => boolean) | undefined;
  attach(shutdown: () => void, hasManagedWork: () => boolean): void {
    this.shutdown = shutdown;
    this.hasManagedWork = hasManagedWork;
  }
  begin(): boolean {
    if (this.closing) return false;
    this.active++;
    return true;
  }
  finish(): void {
    this.active--;
  }
  drain(): boolean {
    if (this.closing) return true;
    if (!this.shutdown || this.active !== 0 || this.hasManagedWork?.()) return false;
    this.closing = true;
    this.shutdown();
    return true;
  }
  get draining(): boolean {
    return this.closing;
  }
}

function isDrain(message: unknown): boolean {
  return (
    !!message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "supervisor.drain"
  );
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
    if (isDrain(message) && !control.drain()) process.send?.({ type: "supervisor.busy" });
  };
  const disconnect = () => {
    control.drain();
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
    process.off("message", receive);
    process.off("disconnect", disconnect);
    if (process.connected) process.disconnect?.();
  }
}
