import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { openLocalRuntimeDriver } from "../../src/remote/agent-local-runtime-driver.js";
import { retainVerifiedRuntime } from "../../src/remote/agent-update-stage.js";

const bytes = Buffer.from(
  "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: 1.19.3\nprocess.send({type:'supervisor.ready',proof:{fixture:true}});process.on('message',()=>process.exit(0));",
);
const baseline = {
  kind: "staged" as const,
  version: "1.19.3",
  sourceSha: "a".repeat(40),
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-native-driver-"));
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
  const staged = await retainVerifiedRuntime(
    config,
    { ...baseline, offeredVersion: baseline.version, size: bytes.length },
    bytes,
    verify,
  );
  return {
    root,
    config,
    enrollment,
    verify,
    staged,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("local driver launches only the prepared verified stage and refuses overlapping or premature close", async () => {
  const f = await fixture();
  try {
    const driver = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    try {
      await driver.ensureExclusive();
      const prepared = await driver.prepare(baseline);
      const child = await prepared.launch("a".repeat(43));
      try {
        expect(await child.ready()).toEqual({ fixture: true });
        await expect(prepared.launch("b".repeat(43))).rejects.toThrow(/running/i);
        expect(() => driver.close()).toThrow(/running/i);
      } finally {
        expect(await child.drainAndStop()).toBe("stopped");
      }
    } finally {
      driver.close();
    }
    expect(readFileSync(f.config, "utf8")).toBe(f.enrollment);
  } finally {
    f.cleanup();
  }
}, 45_000);

test("local driver refuses a changed prepared artifact before spawning", async () => {
  const f = await fixture();
  try {
    const driver = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    try {
      const prepared = await driver.prepare(baseline);
      writeFileSync(f.staged.runtimePath, Buffer.alloc(bytes.length, 65));
      await expect(prepared.launch("a".repeat(43))).rejects.toThrow(/integrity/i);
    } finally {
      driver.close();
    }
  } finally {
    f.cleanup();
  }
}, 45_000);

test("does not prepare an artifact whose signed embedded version differs from its label", async () => {
  const f = await fixture();
  try {
    const mislabeled = { ...baseline, version: "1.20.0" };
    await retainVerifiedRuntime(
      f.config,
      { ...mislabeled, offeredVersion: mislabeled.version, size: bytes.length },
      bytes,
      f.verify,
    );
    const driver = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    try {
      await expect(driver.prepare(mislabeled)).rejects.toThrow(/embedded version/i);
    } finally {
      driver.close();
    }
  } finally {
    f.cleanup();
  }
}, 45_000);

test("rejects replaced enrollment signing identity before launching a prepared runtime", async () => {
  const f = await fixture();
  try {
    const driver = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    try {
      const prepared = await driver.prepare(baseline);
      const changed = { ...JSON.parse(f.enrollment), ...generateEd25519PemKeyPair() };
      writeFileSync(f.config, JSON.stringify(changed));
      await expect(prepared.launch("a".repeat(43))).rejects.toThrow(/enrollment identity changed/i);
    } finally {
      driver.close();
    }
    await expect(
      openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify),
    ).rejects.toThrow(/enrollment identity changed/i);
  } finally {
    f.cleanup();
  }
}, 45_000);

test("allows policy changes without treating them as enrollment replacement", async () => {
  const f = await fixture();
  try {
    const driver = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    driver.close();
    const changed = { ...JSON.parse(f.enrollment), policy: createAgentPolicy("full-admin") };
    writeFileSync(f.config, JSON.stringify(changed));
    const reopened = await openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify);
    try {
      expect(reopened.enrollment.fingerprint).toBe(driver.enrollment.fingerprint);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
}, 45_000);

test("native containment is checked before opening, launching and releasing a local runtime", async () => {
  const f = await fixture();
  try {
    const containment = { assertIdle: vi.fn(), assertRelease: vi.fn() };
    containment.assertIdle.mockImplementationOnce(() => {
      throw new Error("native orphan");
    });
    await expect(
      openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify, containment),
    ).rejects.toThrow("native orphan");
    const driver = await openLocalRuntimeDriver(
      f.config,
      "agt_fixture",
      baseline,
      f.verify,
      containment,
    );
    try {
      const prepared = await driver.prepare(baseline);
      containment.assertIdle.mockImplementationOnce(() => {
        throw new Error("native orphan");
      });
      await expect(prepared.launch("a".repeat(43))).rejects.toThrow("native orphan");
      containment.assertRelease.mockImplementationOnce(() => {
        throw new Error("native orphan");
      });
      expect(() => driver.close()).toThrow("native orphan");
      await expect(
        openLocalRuntimeDriver(f.config, "agt_fixture", baseline, f.verify, containment),
      ).rejects.toThrow(/lease/i);
    } finally {
      driver.close();
    }
  } finally {
    f.cleanup();
  }
}, 45_000);

test("local driver reaps unit leftovers before requiring an idle unit", async () => {
  const f = await fixture();
  try {
    let leftover = false;
    const containment = {
      assertIdle: () => {
        if (leftover) throw new Error("Native service has a remaining process");
      },
      assertRelease: () => containment.assertIdle(),
      settle: vi.fn(async () => {
        leftover = false;
      }),
    };
    const driver = await openLocalRuntimeDriver(
      f.config,
      "agt_fixture",
      baseline,
      f.verify,
      containment,
    );
    try {
      leftover = true;
      await driver.ensureExclusive();
      const prepared = await driver.prepare(baseline);
      leftover = true;
      const child = await prepared.launch("a".repeat(43));
      await child.ready();
      expect(await child.drainAndStop()).toBe("stopped");
      leftover = true;
      await driver.settle();
    } finally {
      driver.close();
    }
    expect(containment.settle).toHaveBeenCalledTimes(3);
  } finally {
    f.cleanup();
  }
}, 45_000);
