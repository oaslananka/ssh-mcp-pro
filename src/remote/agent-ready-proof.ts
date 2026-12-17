import { z } from "zod";
import { nowIso, signEnvelope, verifyEnvelope } from "./crypto.js";
import type { AgentHelloEnvelope } from "./types.js";
import type { AgentActivityLog } from "./agent-activity-log.js";

const proofSchema = z.strictObject({
  type: z.literal("agent.ready.proof"),
  agent_id: z.string().min(1).max(256),
  hello_nonce: z.string().min(16).max(256),
  agent_version: z.string().min(1).max(128),
  issued_at: z.iso.datetime(),
  signature: z.string().min(1).max(256),
});
export type AgentReadyProof = z.infer<typeof proofSchema>;

export function createAgentReadyProof(
  hello: AgentHelloEnvelope,
  signingKey: string,
): AgentReadyProof {
  const proof: AgentReadyProof = {
    type: "agent.ready.proof",
    agent_id: hello.agent_id,
    hello_nonce: hello.nonce,
    agent_version: hello.agent_version,
    issued_at: nowIso(),
    signature: "",
  };
  proof.signature = signEnvelope(proof, signingKey);
  return proof;
}

/** Per-connection challenge. Legacy readiness never authorizes an update confirmation. */
export class AgentReadyTracker {
  private hello: AgentHelloEnvelope | undefined;
  private verified = false;
  constructor(
    private readonly publicKey: string,
    private readonly onVerifiedReady?: ((proof: AgentReadyProof) => void) | undefined,
  ) {}
  recordHello(hello: AgentHelloEnvelope): void {
    this.hello = hello;
    this.verified = false;
  }
  get helloNonce(): string | undefined {
    return this.hello?.nonce;
  }
  accept(value: unknown): "verified" | "legacy" | "rejected" | "duplicate" {
    if (!this.hello) return "rejected";
    if (value === undefined) return this.verified ? "duplicate" : "legacy";
    const parsed = proofSchema.safeParse(value);
    if (!parsed.success) return "rejected";
    const proof = parsed.data;
    if (
      proof.agent_id !== this.hello.agent_id ||
      proof.hello_nonce !== this.hello.nonce ||
      proof.agent_version !== this.hello.agent_version
    )
      return "rejected";
    try {
      if (!verifyEnvelope(proof, this.publicKey)) return "rejected";
    } catch {
      return "rejected";
    }
    if (this.verified) return "duplicate";
    this.verified = true;
    this.onVerifiedReady?.(proof);
    return "verified";
  }
}

export function handleAgentControlMessage(
  payload: Record<string, unknown>,
  agentId: string,
  activity: AgentActivityLog,
  tracker: AgentReadyTracker,
): boolean {
  if (payload.type === "agent.ready") {
    if (payload.agent_id !== agentId) return true;
    const result = tracker.accept(payload.ready_proof);
    if (result === "rejected") {
      activity.event("warn", "signature_rejected", "Invalid agent readiness proof ignored.");
    } else if (result === "verified" || result === "legacy") {
      activity.event(
        "ok",
        "agent_ready",
        result === "verified"
          ? "Signed readiness confirmed. Agent ready for requests."
          : "Legacy ready acknowledgement. Signed update confirmation unavailable.",
      );
      if (!activity.isLiveTty) {
        process.stdout.write("Agent connected: " + agentId + "\n");
      }
    }
    return true;
  }
  if (payload.type === "error") {
    activity.event("error", "control_plane_error", "Server rejected an agent message.");
    return true;
  }
  return false;
}
