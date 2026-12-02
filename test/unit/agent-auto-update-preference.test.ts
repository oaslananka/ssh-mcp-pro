import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  automaticUpdateEnabled,
  setAutomaticUpdate,
} from "../../src/remote/agent-auto-update-preference.js";

test("local owner can enable and disable stable updates without replacing enrollment", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-auto-preference-"));
  try {
    const config = join(root, "agent.json");
    const identity = JSON.stringify({
      agentId: "agt_fixture",
      alias: "fixture",
      server: "https://example.invalid",
      websocketUrl: "wss://example.invalid/api/agents/connect",
      ...generateEd25519PemKeyPair(),
      controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
      policy: createAgentPolicy("operations"),
      enrolledAt: nowIso(),
    });
    writeFileSync(config, identity, { mode: 0o600 });
    expect(automaticUpdateEnabled(config)).toBe(false);
    expect(setAutomaticUpdate(config, true)).toMatchObject({
      automaticUpdates: true,
      channel: "stable",
    });
    expect(automaticUpdateEnabled(config)).toBe(true);
    expect(setAutomaticUpdate(config, true)).toMatchObject({ automaticUpdates: true });
    writeFileSync(join(root, "automatic-updates.json"), "{}");
    expect(() => automaticUpdateEnabled(config)).toThrow(/match enrolled device/i);
    expect(() => setAutomaticUpdate(config, true)).toThrow();
    expect(readFileSync(config, "utf8")).toBe(identity);
    rmSync(join(root, "automatic-updates.json"));
    setAutomaticUpdate(config, true);
    setAutomaticUpdate(config, false);
    expect(automaticUpdateEnabled(config)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
