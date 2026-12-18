import { buildSignedAgentHello } from "../../src/remote/agent-ready-proof.js";
import { expect, test } from "vitest";
import { generateEd25519PemKeyPair, signEnvelope } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  AgentPolicyEvidence,
  createAppliedPolicyAck,
  policyDigest,
} from "../../src/remote/agent-policy-evidence.js";

const controller = generateEd25519PemKeyPair();
const agent = generateEd25519PemKeyPair();
const other = generateEd25519PemKeyPair();
const now = Date.UTC(2026, 11, 2);
const deviceId = "agt_fixture";
const helloNonce = "hello-fixture-nonce-000000000";
const original = createAgentPolicy("read-only");
test("rejects unexpected local fields before sending the signed hello", () => {
  const input = {
    agentId: deviceId,
    policy: original,
    privateKeyPem: agent.privateKeyPem,
    agentVersion: "1.0.0",
    baseHost: { hostname: "fixture", os: "Windows_NT", arch: "x64", platform: "win32" },
  };
  expect(buildSignedAgentHello(input).agent_id).toBe(deviceId);
  expect(() => buildSignedAgentHello({ ...input, agentId: "bad id\n" })).toThrow();
  const baseHost = { ...input.baseHost, unexpected: "not wire data" };
  expect(() => buildSignedAgentHello({ ...input, baseHost })).toThrow();
});
const updated = { ...createAgentPolicy("operations"), version: 2 };
test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", {}])(
  "rejects invalid local policy version %j",
  (version) => {
    const challenge = connection().challenge(original, controller.privateKeyPem, now);
    expect(acknowledge(challenge, { ...original, version: version as number })).toBeNull();
  },
);

const connection = () => new AgentPolicyEvidence(deviceId, helloNonce, agent.publicKeyPem);
const acknowledge = (challenge: unknown, policy = original, at = now) =>
  createAppliedPolicyAck(
    challenge,
    deviceId,
    helloNonce,
    policy,
    controller.publicKeyPem,
    agent.privateKeyPem,
    at,
  );

test("configured policy remains unknown until an authenticated device acknowledges the exact policy on the live connection", () => {
  const live = connection();
  expect(live.status(original)).toEqual({
    state: "unknown",
    configuredVersion: 1,
    appliedVersion: null,
  });
  const challenge = live.challenge(original, controller.privateKeyPem, now);
  expect(live.status(original).state).toBe("unknown");
  const ack = acknowledge(challenge)!;
  expect(ack).not.toBeNull();
  // Only the allowlisted public evidence fields are transmitted; neither the
  // policy body nor either private key is present in the acknowledgement.
  expect(Object.keys(ack!).sort()).toEqual(
    [
      "agent_id",
      "challenge_nonce",
      "hello_nonce",
      "issued_at",
      "policy_digest",
      "policy_version",
      "signature",
      "type",
    ].sort(),
  );
  expect(JSON.stringify(ack)).not.toContain(agent.privateKeyPem);
  expect(JSON.stringify(ack)).not.toContain(controller.privateKeyPem);

  expect(live.accept(ack, now)).toBe(true);
  expect(live.status(original)).toEqual({
    state: "applied",
    configuredVersion: 1,
    appliedVersion: 1,
  });
  expect(live.accept(ack, now)).toBe(false);
  expect(live.status(updated)).toEqual({
    state: "pending",
    configuredVersion: 2,
    appliedVersion: 1,
  });
  const next = live.challenge(updated, controller.privateKeyPem, now);
  expect(live.accept(acknowledge(next, updated), now)).toBe(true);
  expect(live.status(updated)).toEqual({
    state: "applied",
    configuredVersion: 2,
    appliedVersion: 2,
  });
  expect(connection().status(updated).state).toBe("unknown");
});

test("a signed acknowledgement of a different policy digest is not proof of the configured policy", () => {
  const live = connection(),
    challenge = live.challenge(original, controller.privateKeyPem, now);
  const wrong = { ...original, allowPaths: ["/different"] };
  expect(policyDigest(wrong)).not.toBe(policyDigest(original));
  expect(
    policyDigest({
      ...original,
      capabilities: Object.fromEntries(
        Object.entries(original.capabilities).reverse(),
      ) as typeof original.capabilities,
    }),
  ).toBe(policyDigest(original));
  const mismatchAck = acknowledge(challenge, wrong)!;
  expect(mismatchAck.policy_digest).toBe(policyDigest(wrong));
  expect(JSON.stringify(mismatchAck)).not.toContain("/different");
  expect(JSON.stringify(mismatchAck)).not.toContain("allowPaths");
  expect(live.accept(mismatchAck, now)).toBe(true);
  expect(live.status(original)).toEqual({
    state: "pending",
    configuredVersion: 1,
    appliedVersion: 1,
  });
});

test("agent rejects absent, forged, expired, future, wrong-device and wrong-connection challenges", () => {
  const live = connection(),
    challenge = live.challenge(original, controller.privateKeyPem, now);
  expect(acknowledge(undefined)).toBeNull();
  for (const change of [
    { agent_id: "agt_other" },
    { hello_nonce: "different-hello-nonce-0000000" },
    { issued_at: new Date(now - 300001).toISOString() },
    { issued_at: new Date(now + 30001).toISOString() },
  ]) {
    const altered = { ...challenge, ...change };
    altered.signature = signEnvelope(altered, controller.privateKeyPem);
    expect(acknowledge(altered)).toBeNull();
  }
  expect(acknowledge({ ...challenge, policy_digest: "0".repeat(64) })).toBeNull();
  expect(acknowledge({ ...challenge, extra: true })).toBeNull();
});

test("server rejects forged, stale, replayed, superseded and wrong-device acknowledgements without losing a valid outstanding challenge", () => {
  const live = connection(),
    first = live.challenge(original, controller.privateKeyPem, now);
  const second = live.challenge(updated, controller.privateKeyPem, now);
  const ack = acknowledge(second, updated)!;
  expect(live.accept(acknowledge(first), now)).toBe(false);
  expect(live.accept({ ...ack, signature: signEnvelope(ack, other.privateKeyPem) }, now)).toBe(
    false,
  );
  for (const change of [
    { agent_id: "agt_other" },
    { hello_nonce: "different-hello-nonce-0000000" },
    { challenge_nonce: "different-challenge-nonce-000" },
    { issued_at: new Date(now - 300001).toISOString() },
    { issued_at: new Date(now + 30001).toISOString() },
  ]) {
    const altered = { ...ack, ...change };
    altered.signature = signEnvelope(altered, agent.privateKeyPem);
    expect(live.accept(altered, now)).toBe(false);
  }
  expect(live.accept(ack, now + 300001)).toBe(false);
  expect(live.status(updated).state).toBe("unknown");
  expect(live.accept(ack, now)).toBe(false);
  const freshChallenge = live.challenge(updated, controller.privateKeyPem, now + 300002);
  const freshAck = acknowledge(freshChallenge, updated, now + 300002);
  expect(live.accept(freshAck, now + 300002)).toBe(true);
  expect(live.accept(freshAck, now + 300002)).toBe(false);
  expect(live.status(updated).state).toBe("applied");
});
