import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";
import { openLocalRuntimeDriver } from "../../src/remote/agent-local-runtime-driver.js";
import type { AttestationCommand } from "../../src/remote/agent-update-attestation.js";

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-offline-supervisor-"));
  const config = join(root, "agent.json");
  writeFileSync(
    config,
    JSON.stringify({
      agentId: "agt_offline",
      alias: "Offline fixture",
      server: "https://example.invalid",
      websocketUrl: "wss://example.invalid/api/agents/connect",
      ...generateEd25519PemKeyPair(),
      controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
      enrolledAt: nowIso(),
      policy: createAgentPolicy("operations"),
    }),
    { mode: 0o600 },
  );
  async function stage(version: string) {
    const bytes = Buffer.from(
      "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " + version + "\nfixture",
    );
    const reference = {
      kind: "staged" as const,
      version,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sourceSha: "a".repeat(40),
    };
    await retainVerifiedRuntime(
      config,
      { ...reference, offeredVersion: version, size: bytes.length },
      bytes,
      async () => {},
    );
    return reference;
  }
  const baseline = await stage("1.19.3");
  const candidate = await stage("1.20.0");
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ attestations: [{ bundle: { fixture: true } }] }),
  );
  const command = vi.fn<AttestationCommand>(async (args) => {
    if (args[1] === "trusted-root") return '{"fixture":"trusted"}\n';
    return JSON.stringify([
      {
        verificationResult: {
          signature: {
            certificate: {
              sourceRepositoryIdentifier: "1283304039",
              sourceRepositoryOwnerIdentifier: "285490571",
            },
          },
        },
      },
    ]);
  });
  return {
    root,
    config,
    baseline,
    candidate,
    fetcher,
    command,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("reopens recorded active runtime offline from protected evidence and refuses an unconfirmed candidate", async () => {
  const f = await fixture();
  try {
    const options = { mode: "online" as const, fetcher: f.fetcher, command: f.command };
    const first = await openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, options);
    try {
      await first.prepare(f.candidate);
    } finally {
      first.close();
    }
    const onlineCalls = f.fetcher.mock.calls.length;
    f.fetcher.mockRejectedValue(new Error("network disabled"));
    f.command.mockClear();
    const offline = await openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, {
      ...options,
      mode: "offline",
    });
    try {
      expect(offline.journal.read().active).toEqual(f.baseline);
      await offline.prepare(f.baseline);
      await expect(offline.prepare(f.candidate)).rejects.toThrow(/offline.*active/i);
      expect(f.fetcher).toHaveBeenCalledTimes(onlineCalls);
      expect(f.command.mock.calls.map(([args]) => args[1])).toEqual(["verify", "verify"]);
    } finally {
      offline.close();
    }
    // Online mode must not silently fall back to cached evidence on a fetch failure.
    await expect(
      openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, options),
    ).rejects.toThrow("network disabled");
  } finally {
    f.cleanup();
  }
}, 60_000);

test("offline mode does not initialize a new journal or retrieve trust roots", async () => {
  const f = await fixture();
  try {
    await expect(
      openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, {
        mode: "offline",
        fetcher: f.fetcher,
        command: f.command,
      }),
    ).rejects.toThrow(/existing.*journal/i);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.command).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, "updates", "supervisor", "runtime.db"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("offline mode refuses a journal with no retained evidence", async () => {
  const f = await fixture();
  try {
    const first = await openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, async () => {});
    first.close();
    await expect(
      openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, {
        mode: "offline",
        fetcher: f.fetcher,
        command: f.command,
      }),
    ).rejects.toThrow(/retained attestation/i);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
}, 30_000);

test("offline recovery rejects evidence whose stored identity has been corrupted", async () => {
  const f = await fixture();
  try {
    const options = { mode: "online" as const, fetcher: f.fetcher, command: f.command };
    const first = await openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, options);
    first.close();
    const db = new DatabaseSync(join(f.root, "updates", "supervisor", "runtime.db"));
    try {
      const row = db.prepare("SELECT evidence FROM runtime_attestation_evidence").get();
      const evidence = JSON.parse(String(row?.evidence));
      evidence.sourceSha = "b".repeat(40);
      db.prepare("UPDATE runtime_attestation_evidence SET evidence = ?").run(
        JSON.stringify(evidence),
      );
    } finally {
      db.close();
    }
    f.command.mockClear();
    await expect(
      openLocalRuntimeDriver(f.config, "agt_offline", f.baseline, {
        ...options,
        mode: "offline",
      }),
    ).rejects.toThrow(/attestation identity/i);
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
}, 45_000);
