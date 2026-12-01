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
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";
import { openSupervisorStore } from "../../src/remote/agent-supervisor-store.js";
import { acquireSupervisorLease } from "../../src/remote/agent-supervisor-lease.js";
import { createNativeMigrationRecord } from "../../src/remote/agent-native-migration-record.js";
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

async function recoveryFixture() {
  const f = await fixture();
  const directory = join(f.root, "updates", "supervisor");
  const oldNative = {
    kind: "systemd" as const,
    scope: "user" as const,
    unit: "ssh-mcp-pro-agent.service",
    group: "/user.slice/ssh-mcp-pro-agent.service",
    invocation: "a".repeat(32),
  };
  const current = { ...oldNative, invocation: "b".repeat(32) };
  const store = await openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, oldNative);
  const enrollment = store.enrollment;
  const pending = store.journal.begin({ ...baseline, version: "1.20.0" });
  store.close();
  const previous = acquireSupervisorLease(directory, {
    deviceId: enrollment.deviceId,
    enrollmentFingerprint: enrollment.fingerprint,
    native: oldNative,
  });
  const marker = join(directory, "supervisor.lock");
  const original = readFileSync(marker);
  const expectedId: string = JSON.parse(original.toString()).id;
  const proveOwnership = vi.fn(() => current);
  const recovery = { expectedId, proveOwnership };
  return { ...f, directory, marker, original, previous, pending, recovery, current };
}

test.skipIf(process.platform !== "linux")(
  "explicit store recovery verifies the selected runtime before replacing the old lease and retains pending metadata",
  async () => {
    const f = await recoveryFixture();
    try {
      let verified = 0;
      const verify = vi.fn(async () => {
        if (++verified === 1) expect(readFileSync(f.marker)).toEqual(f.original);
      });
      const store = await openSupervisorStore(
        f.config,
        "agt_fixture",
        baseline,
        verify,
        f.current,
        f.recovery,
      );
      try {
        expect(verified).toBeGreaterThanOrEqual(1);
        expect(f.recovery.proveOwnership).toHaveBeenCalled();
        expect(store.journal.read().pending).toEqual(f.pending);
        expect(store.journal.read().active).toEqual(baseline);
        expect(JSON.parse(readFileSync(f.marker, "utf8")).binding.native).toEqual(f.current);
        store.assertOwned();
      } finally {
        store.close();
      }
    } finally {
      f.cleanup();
    }
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "failed runtime verification or missing journal leaves the old lease untouched",
  async () => {
    const f = await recoveryFixture();
    try {
      const rejected = vi.fn(async () => {
        throw new Error("runtime verification rejected");
      });
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, rejected, f.current, f.recovery),
      ).rejects.toThrow("runtime verification rejected");
      expect(readFileSync(f.marker)).toEqual(f.original);
      rmSync(join(f.directory, "runtime.db"));
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, f.current, f.recovery),
      ).rejects.toThrow("Recovery requires an existing supervisor journal");
      expect(readFileSync(f.marker)).toEqual(f.original);
      expect(existsSync(join(f.directory, "runtime.db"))).toBe(false);
    } finally {
      f.cleanup();
    }
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "recovery refuses a WAL-mode journal without creating SQLite sidecars",
  async () => {
    const f = await recoveryFixture();
    try {
      const path = join(f.directory, "runtime.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode=WAL");
      db.close();
      expect(existsSync(path + "-wal")).toBe(false);
      expect(existsSync(path + "-shm")).toBe(false);
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, f.current, f.recovery),
      ).rejects.toThrow(/rollback journal mode/i);
      expect(existsSync(path + "-wal")).toBe(false);
      expect(existsSync(path + "-shm")).toBe(false);
      expect(readFileSync(f.marker)).toEqual(f.original);
    } finally {
      f.cleanup();
    }
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "recovery retains the replacement lease if post-replacement verification fails",
  async () => {
    const f = await recoveryFixture();
    try {
      let checks = 0;
      const verify = vi.fn(async () => {
        if (++checks === 2) throw new Error("verification rejected after replacement");
      });
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, verify, f.current, f.recovery),
      ).rejects.toThrow("verification rejected after replacement");
      expect(JSON.parse(readFileSync(f.marker, "utf8")).binding.native).toEqual(f.current);
      expect(
        readFileSync(join(f.directory, "supervisor-recovered-" + f.recovery.expectedId + ".lock")),
      ).toEqual(f.original);
    } finally {
      f.cleanup();
    }
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "recovery cannot cross native platform boundaries or proceed without a current identity",
  async () => {
    const f = await recoveryFixture();
    try {
      const other = {
        kind: "windows-job" as const,
        jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
      };
      for (const native of [undefined, other]) {
        await expect(
          openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, native, f.recovery),
        ).rejects.toThrow(/native recovery platform/i);
        expect(readFileSync(f.marker)).toEqual(f.original);
      }
      expect(f.recovery.proveOwnership).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  },
  30000,
);

test.skipIf(process.platform !== "linux")(
  "store recovery refuses changed confirmation, proof, native migration and enrollment before replacing the lease",
  async () => {
    const f = await recoveryFixture();
    try {
      const attempt = () =>
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, f.current, f.recovery);
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, f.verify, f.current, {
          ...f.recovery,
          expectedId: "wrong",
        }),
      ).rejects.toThrow(/confirmation/i);
      f.recovery.proveOwnership.mockReturnValueOnce({ ...f.current, invocation: "d".repeat(32) });
      await expect(attempt()).rejects.toThrow(/ownership changed/i);
      const definition = Buffer.from("fixture original unit");
      const record = createNativeMigrationRecord(f.config, {
        deviceId: "agt_fixture",
        baseline,
        legacy: {
          platform: "systemd-user",
          definition: definition.toString("base64"),
          definitionSha256: createHash("sha256").update(definition).digest("hex"),
          enabled: true,
        },
      });
      try {
        await expect(attempt()).rejects.toThrow(/committed native migration/i);
        for (const phase of [
          "legacy_stopping",
          "legacy_stopped",
          "trial_starting",
          "trial_ready",
          "committing",
          "committed",
        ] as const)
          record.advance(phase);
      } finally {
        record.close();
      }
      const original = readFileSync(f.config);
      const altered = { ...JSON.parse(original.toString()), ...generateEd25519PemKeyPair() };
      const verify = vi.fn(async () => {
        writeFileSync(f.config, JSON.stringify(altered));
      });
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, verify, f.current, f.recovery),
      ).rejects.toThrow(/enrollment identity changed/i);
      expect(readFileSync(f.marker)).toEqual(f.original);
      writeFileSync(f.config, original);
      const recovered = await attempt();
      recovered.close();
    } finally {
      f.cleanup();
    }
  },
  30000,
);

test.skipIf(process.platform !== "linux")(
  "store recovery refuses a journal changed during verification without discarding the original lease",
  async () => {
    const f = await recoveryFixture();
    try {
      const path = join(f.directory, "runtime.db");
      const verify = vi.fn(async () => {
        const db = new DatabaseSync(path);
        try {
          db.exec("CREATE TABLE fixture_change (id INTEGER)");
        } finally {
          db.close();
        }
      });
      await expect(
        openSupervisorStore(f.config, "agt_fixture", baseline, verify, f.current, f.recovery),
      ).rejects.toThrow(/journal changed/i);
      expect(readFileSync(f.marker)).toEqual(f.original);
      expect(existsSync(path)).toBe(true);
    } finally {
      f.cleanup();
    }
  },
  30000,
);
