import { z } from "zod";
import { nowIso, randomToken, signEnvelope, verifyEnvelope } from "./crypto.js";
import { parseAgentHelloEnvelope, parseControlPlaneEnvelope } from "./schemas.js";
import type {
  AgentHelloEnvelope,
  AgentHostMetadata,
  AgentPolicy,
  AgentRuntimeHealth,
} from "./types.js";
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

export function buildSignedAgentHello(params: {
  agentId: string;
  policy: AgentPolicy;
  privateKeyPem: string;
  agentVersion: string;
  baseHost: AgentHostMetadata;
  nonce?: string | undefined;
  runtimeHealth?: AgentRuntimeHealth | undefined;
}): AgentHelloEnvelope {
  const hello: AgentHelloEnvelope = {
    type: "agent.hello",
    agent_id: z
      .string()
      .max(256)
      .regex(/^[a-zA-Z0-9_-]+$/u)
      .parse(params.agentId),
    timestamp: nowIso(),
    nonce: params.nonce ?? randomToken(16),
    capabilities: Object.entries(params.policy.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([capability]) => capability as AgentHelloEnvelope["capabilities"][number]),
    agent_version: params.agentVersion,
    host: {
      ...params.baseHost,
      ...(params.runtimeHealth ? { runtime_health: params.runtimeHealth } : {}),
    },
    signature: "",
  };
  hello.signature = signEnvelope(hello as unknown as Record<string, unknown>, params.privateKeyPem);
  // Validate the complete signed wire object before any local metadata leaves the agent.
  return parseAgentHelloEnvelope(hello);
}

export function parseVerifiedControlPlaneEnvelope(
  payload: unknown,
  agentId: string,
  controlPlanePublicKeyPem: string,
  activity: AgentActivityLog,
): ReturnType<typeof parseControlPlaneEnvelope> | undefined {
  let envelope: ReturnType<typeof parseControlPlaneEnvelope>;
  try {
    envelope = parseControlPlaneEnvelope(payload);
  } catch {
    activity.event("warn", "message_rejected", "Invalid control-plane envelope ignored.");
    return undefined;
  }
  if (envelope.agent_id !== agentId) return undefined;
  if (!verifyEnvelope(envelope as unknown as Record<string, unknown>, controlPlanePublicKeyPem)) {
    activity.event("warn", "signature_rejected", "Unverified control-plane message ignored.");
    return undefined;
  }
  return envelope;
}
