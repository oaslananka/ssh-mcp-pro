import { describe, expect, test } from "vitest";
import {
  generateEd25519PemKeyPair,
  signEnvelope,
  verifyEnvelope,
} from "../../src/remote/crypto.js";
import { parseActionRequestEnvelope, parseControlPlaneEnvelope } from "../../src/remote/schemas.js";

const connectionId = "con_0123456789abcdef0123456789abcdef";
const otherConnectionId = "con_abcdef0123456789abcdef0123456789";

const base = {
  type: "action.request",
  action_id: "act_fixture",
  agent_id: "agt_fixture",
  user_id: "github:1",
  tool: "browser_read_page",
  capability: "browser.read",
  args: { browser: "fixture", tab_id: 7 },
  policy_version: 1,
  issued_at: "2026-12-14T03:00:00.000Z",
  deadline: "2026-12-14T03:00:30.000Z",
  nonce: "fixture-nonce-12345",
  signature: "fixture",
};

describe("signed browser connection identity contract", () => {
  test("requires a bounded top-level connection identifier for browser actions", () => {
    expect(() => parseActionRequestEnvelope(base)).toThrow();
    for (const invalid of [
      "",
      "conn with spaces",
      "legacy",
      "con_fixture",
      "a".repeat(129),
      123,
      null,
    ]) {
      expect(() => parseActionRequestEnvelope({ ...base, connection_id: invalid })).toThrow();
    }
    const action = parseActionRequestEnvelope({ ...base, connection_id: connectionId });
    expect(action.connection_id).toBe(connectionId);
    expect(parseControlPlaneEnvelope(action)).toEqual(action);
  });

  test("model arguments cannot supply connection authority", () => {
    expect(() =>
      parseActionRequestEnvelope({
        ...base,
        args: { ...base.args, connection_id: connectionId },
      }),
    ).toThrow();
    expect(() =>
      parseActionRequestEnvelope({
        ...base,
        connection_id: connectionId,
        args: { ...base.args, connection_id: otherConnectionId },
      }),
    ).toThrow();
  });

  test("preserves the legacy non-browser wire contract", () => {
    const legacy = { ...base, tool: "get_system_status", capability: "system.read", args: {} };
    expect(parseActionRequestEnvelope(legacy)).toEqual(legacy);
    expect(() => parseActionRequestEnvelope({ ...legacy, connection_id: connectionId })).toThrow();
  });

  test("binding survives parsing and is covered by the existing signature", () => {
    const keys = generateEd25519PemKeyPair();
    const unsigned = { ...base, connection_id: connectionId, signature: "" };
    const signed = { ...unsigned, signature: signEnvelope(unsigned, keys.privateKeyPem) };
    const parsed = parseControlPlaneEnvelope(signed);
    expect(verifyEnvelope(parsed as unknown as Record<string, unknown>, keys.publicKeyPem)).toBe(
      true,
    );
    expect(verifyEnvelope({ ...signed, connection_id: otherConnectionId }, keys.publicKeyPem)).toBe(
      false,
    );
    expect(verifyEnvelope(base, keys.publicKeyPem)).toBe(false);
  });
});
