import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, randomToken, signEnvelope, verifyEnvelope } from "./crypto.js";
import type { AgentPolicy } from "./types.js";

const lifetimeMs = 300_000;
const futureSkewMs = 30_000;
const identity = {
  agent_id: z.string().min(1).max(256),
  hello_nonce: z.string().min(16).max(256),
  issued_at: z.iso.datetime(),
  signature: z.string().min(1).max(256),
};
const policyIdentity = {
  policy_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  policy_digest: z.string().regex(/^[a-f0-9]{64}$/u),
};
const challengeSchema = z.strictObject({
  type: z.literal("policy.challenge"),
  ...identity,
  ...policyIdentity,
  nonce: z.string().min(16).max(256),
});
const ackSchema = z.strictObject({
  type: z.literal("policy.applied"),
  ...identity,
  ...policyIdentity,
  challenge_nonce: z.string().min(16).max(256),
});
type Challenge = z.infer<typeof challengeSchema>;
type AppliedAck = z.infer<typeof ackSchema>;

export interface AppliedPolicyStatus {
  state: "unknown" | "pending" | "applied";
  configuredVersion: number;
  appliedVersion: number | null;
}

export function policyDigest(policy: AgentPolicy): string {
  return createHash("sha256").update(canonicalJson(policy)).digest("hex");
}

function fresh(issuedAt: string, now: number): boolean {
  const age = now - Date.parse(issuedAt);
  return Number.isFinite(age) && age >= -futureSkewMs && age <= lifetimeMs;
}

function verified(value: Challenge | AppliedAck, key: string): boolean {
  try {
    return verifyEnvelope(value, key);
  } catch {
    return false;
  }
}

/** A challenge never changes policy. Report the policy actually loaded by
 * the executor, only to a server that proves support on this connection. */
export function createAppliedPolicyAck(
  value: unknown,
  agentId: string,
  helloNonce: string,
  applied: AgentPolicy,
  serverPublicKey: string,
  agentSigningKey: string,
  now = Date.now(),
): AppliedAck | null {
  const parsed = challengeSchema.safeParse(value);
  if (!parsed.success) return null;
  const challenge = parsed.data;
  if (
    challenge.agent_id !== agentId ||
    challenge.hello_nonce !== helloNonce ||
    !fresh(challenge.issued_at, now) ||
    !verified(challenge, serverPublicKey)
  )
    return null;
  const version = policyIdentity.policy_version.safeParse(applied.version);
  if (!version.success) return null;
  const ack: AppliedAck = {
    type: "policy.applied",
    agent_id: challenge.agent_id,
    hello_nonce: challenge.hello_nonce,
    challenge_nonce: challenge.nonce,
    policy_version: version.data,
    policy_digest: policyDigest(applied),
    issued_at: new Date(now).toISOString(),
    signature: "",
  };
  ack.signature = signEnvelope(ack, agentSigningKey);
  return ackSchema.parse(ack);
}

/** Only the two explicit challenge message forms can request an acknowledgement. */
export function acknowledgePolicyChallenge(
  message: Record<string, unknown>,
  config: { agentId: string; controlPlanePublicKeyPem: string; privateKeyPem: string },
  helloNonce: string | undefined,
  applied: AgentPolicy,
): AppliedAck | null {
  if (!helloNonce) return null;
  if (message.type !== "agent.ready" && message.type !== "policy.challenge") return null;
  return createAppliedPolicyAck(
    message.type === "agent.ready" ? message.policy_challenge : message,
    config.agentId,
    helloNonce,
    applied,
    config.controlPlanePublicKeyPem,
    config.privateKeyPem,
  );
}

/** Bounded, connection-local evidence. Reconnect/restart begins unknown.
 * No socket readiness, hello capability list or configured policy implies
 * application. One outstanding server nonce supersedes earlier challenges. */
export class AgentPolicyEvidence {
  private outstanding: Challenge | undefined;
  private observed: { version: number; digest: string } | undefined;

  constructor(
    private readonly agentId: string,
    private readonly helloNonce: string,
    private readonly agentPublicKey: string,
  ) {}

  challenge(policy: AgentPolicy, serverSigningKey: string, now = Date.now()): Challenge {
    const challenge: Challenge = {
      type: "policy.challenge",
      agent_id: this.agentId,
      hello_nonce: this.helloNonce,
      nonce: randomToken(32),
      policy_version: policy.version,
      policy_digest: policyDigest(policy),
      issued_at: new Date(now).toISOString(),
      signature: "",
    };
    challenge.signature = signEnvelope(challenge, serverSigningKey);
    this.outstanding = { ...challenge };
    return challenge;
  }

  get hasAcknowledged(): boolean {
    return this.observed !== undefined;
  }

  challengeTargets(policy: AgentPolicy): boolean {
    return (
      this.outstanding?.policy_version === policy.version &&
      this.outstanding.policy_digest === policyDigest(policy)
    );
  }

  accept(value: unknown, now = Date.now()): boolean {
    const expected = this.outstanding;
    if (!expected) return false;
    if (!fresh(expected.issued_at, now)) {
      this.outstanding = undefined;
      return false;
    }
    const parsed = ackSchema.safeParse(value);
    if (!parsed.success) return false;
    const ack = parsed.data;
    if (
      ack.agent_id !== this.agentId ||
      ack.hello_nonce !== this.helloNonce ||
      ack.challenge_nonce !== expected.nonce ||
      !fresh(ack.issued_at, now) ||
      !verified(ack, this.agentPublicKey)
    )
      return false;
    this.outstanding = undefined;
    this.observed = { version: ack.policy_version, digest: ack.policy_digest };
    return true;
  }

  status(configured: AgentPolicy): AppliedPolicyStatus {
    const observed = this.observed;
    const matched =
      observed?.version === configured.version && observed.digest === policyDigest(configured);
    return {
      state: observed ? (matched ? "applied" : "pending") : "unknown",
      configuredVersion: configured.version,
      appliedVersion: observed?.version ?? null,
    };
  }
}
