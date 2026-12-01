import {
  chmodSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";
import { openSupervisorStore } from "../../src/remote/agent-supervisor-store.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";

const bytes = Buffer.from(
  "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: 1.19.3\nfixture runtime",
);
const baseline = {
  kind: "staged" as const,
  version: "1.19.3",
  sourceSha: "a".repeat(40),
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-supervisor-store-"));
  const config = join(root, "agent.json");
  const enrollment = JSON.stringify({
    agentId: "agt_fixture",
    alias: "Fixture",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    enrolledAt: nowIso(),
    policy: createAgentPolicy("operations"),
  });
  writeFileSync(config, enrollment, { mode: 0o600 });
  const verify = vi.fn(async () => {});
  await retainVerifiedRuntime(
    config,
    { ...baseline, offeredVersion: baseline.version, size: bytes.length },
    bytes,
    verify,
  );
  return { root, config, verify, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("opens a verified staged baseline, binds journal to device and prevents another owner", async () => {
  const f = await fixture();
  try {
    const store = await openSupervisorStore(f.config, "agt_fixture", baseline, f.verify);
    try {
      expect(store.journal.read().active).toEqual(baseline);
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify),
      ).rejects.toThrow(/lease/i);
    } finally {
      store.close();
    }
    const reopened = await openSupervisorStore(f.config, "agt_fixture", baseline, f.verify);
    reopened.close();
    await expect(openSupervisorStore(f.config, "agt_other", baseline, f.verify)).rejects.toThrow(
      /device/i,
    );
  } finally {
    f.cleanup();
  }
}, 30_000);

test("does not initialize a journal from a mismatched baseline digest", async () => {
  const f = await fixture();
  try {
    await expect(
      openSupervisorStore(
        f.config,
        "agt_fixture",
        { ...baseline, sha256: "b".repeat(64) },
        f.verify,
      ),
    ).rejects.toThrow(/identity/i);
    expect(existsSync(join(f.root, "updates", "supervisor", "runtime.db"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("does not reuse a redirected journal directory", async () => {
  const f = await fixture();
  try {
    const target = join(f.root, "redirect");
    mkdirSync(target, { mode: 0o700 });
    const { symlinkSync } = await import("node:fs");
    symlinkSync(target, join(f.root, "updates", "supervisor"), "junction");
    await expect(openSupervisorStore(f.config, "agt_fixture", baseline, f.verify)).rejects.toThrow(
      /directory|path/i,
    );
    expect(existsSync(join(target, "runtime.db"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("rejects a directory accessible to untrusted local principals", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-supervisor-public-"));
  try {
    if (process.platform === "win32") {
      execFileSync(
        join(process.env.SystemRoot!, "System32", "icacls.exe"),
        [root, "/grant", "*S-1-1-0:(R)"],
        { stdio: "pipe", timeout: 10_000 },
      );
    } else {
      chmodSync(root, 0o755);
    }
    expect(() => assertPrivateSupervisorPaths([{ path: root, kind: "directory" }])).toThrow(
      /private/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("rejects an enrollment that does not belong to the requested device before initializing the journal", async () => {
  const f = await fixture();
  try {
    await expect(openSupervisorStore(f.config, "agt_other", baseline, f.verify)).rejects.toThrow(
      /device/i,
    );
    expect(existsSync(join(f.root, "updates", "supervisor", "runtime.db"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("rejects malformed enrollment before initializing the journal", async () => {
  const f = await fixture();
  try {
    writeFileSync(f.config, "{}");
    await expect(openSupervisorStore(f.config, "agt_fixture", baseline, f.verify)).rejects.toThrow(
      /enrollment/i,
    );
    expect(existsSync(join(f.root, "updates", "supervisor", "runtime.db"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("rejects a mismatched private key or cross-origin enrollment destination", async () => {
  const f = await fixture();
  try {
    const original = JSON.parse(readFileSync(f.config, "utf8"));
    for (const change of [
      { privateKeyPem: generateEd25519PemKeyPair().privateKeyPem },
      { websocketUrl: "wss://other.example.invalid/api/agents/connect" },
    ]) {
      writeFileSync(f.config, JSON.stringify({ ...original, ...change }));
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify),
      ).rejects.toThrow(/signing identity or destination/i);
      expect(existsSync(join(f.root, "updates", "supervisor", "runtime.db"))).toBe(false);
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("durably binds the lease to enrollment and native ownership without exposing private keys", async () => {
  const f = await fixture();
  try {
    const native = {
      kind: "systemd" as const,
      scope: "user" as const,
      unit: "ssh-mcp-pro-agent.service",
      group: "/user.slice/ssh-mcp-pro-agent.service",
      invocation: "a".repeat(32),
    };
    const store = await openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, native);
    try {
      const marker = readFileSync(join(f.root, "updates", "supervisor", "supervisor.lock"), "utf8");
      expect(JSON.parse(marker)).toMatchObject({
        schema: 2,
        binding: {
          deviceId: "agt_fixture",
          enrollmentFingerprint: store.enrollment.fingerprint,
          native,
        },
      });
      expect(marker).not.toContain("PRIVATE KEY");
      expect(marker).not.toContain("https://");
      expect(() => store.assertOwned()).not.toThrow();
    } finally {
      store.close();
    }
  } finally {
    f.cleanup();
  }
}, 30_000);
