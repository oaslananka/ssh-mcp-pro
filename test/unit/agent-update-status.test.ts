import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import { readSupervisorEnrollment } from "../../src/remote/agent-supervisor-enrollment.js";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";
import { createNativeMigrationRecord } from "../../src/remote/agent-native-migration-record.js";
import { runAgentUpdateCommand } from "../../src/remote/agent-update-release.js";
import { setAutomaticUpdate } from "../../src/remote/agent-auto-update-preference.js";

const baseline = {
  kind: "staged" as const,
  version: "1.19.3",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const candidate = { ...baseline, version: "1.20.0", sha256: "c".repeat(64) };
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-update-status-"));
  const config = join(root, "agent.json");
  const identity = JSON.stringify({
    agentId: "agt_fixture",
    alias: "Fixture",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    enrolledAt: nowIso(),
    policy: createAgentPolicy("operations"),
  });
  writeFileSync(config, identity, { mode: 0o600 });
  const directory = join(root, "updates", "supervisor");
  const file = join(directory, "runtime.db");
  function open() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, "", { mode: 0o600, flag: "wx" });
    const db = new DatabaseSync(file);
    return {
      db,
      journal: new RuntimeUpdateJournal(
        db,
        "agt_fixture",
        baseline,
        readSupervisorEnrollment(config).fingerprint,
      ),
    };
  }
  const status = () => runAgentUpdateCommand(["update", "status"], "1.19.3", config);
  return {
    root,
    config,
    identity,
    directory,
    file,
    open,
    status,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("status on an enrolled unsupervised device is read-only and does not invent a running version", async () => {
  const f = fixture();
  try {
    expect(await f.status()).toMatchObject({
      deviceId: "agt_fixture",
      cliVersion: "1.19.3",
      automaticUpdates: false,
      channel: "stable",
      journal: "not_initialized",
      selectedVersion: null,
      previousVersion: null,
      pendingVersion: null,
      lastFailure: null,
      lease: "not_present",
      recoveryLeaseId: null,
      migration: null,
      connection: "not_verified",
      nextAction: "check",
    });
    expect(existsSync(join(f.root, "updates"))).toBe(false);
    expect(readFileSync(f.config, "utf8")).toBe(f.identity);
  } finally {
    f.cleanup();
  }
}, 30000);

test("reports the recorded selection and pending candidate without acquiring a live supervisor lease", async () => {
  const f = fixture();
  try {
    const { db, journal } = f.open();
    try {
      journal.confirm(journal.begin(candidate).id, candidate);
      journal.begin({ ...candidate, version: "1.20.1" });
      const marker = join(f.directory, "supervisor.lock");
      const legacyMarker =
        JSON.stringify({ id: randomUUID(), pid: 123, startedAt: nowIso() }) + "\n";
      writeFileSync(marker, legacyMarker, { mode: 0o600 });
      setAutomaticUpdate(f.config, true);
      const bytes = readFileSync(f.file);
      const status = await f.status();
      expect(status).toMatchObject({
        automaticUpdates: true,
        journal: "recorded",
        selectedVersion: "1.20.0",
        previousVersion: "1.19.3",
        pendingVersion: "1.20.1",
        lease: "present_unverified",
        leaseBinding: "legacy_unbound",
        recoveryLeaseId: null,
        connection: "not_verified",
        nextAction: "wait_or_inspect",
      });
      expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
      expect(status).not.toHaveProperty("enrollmentFingerprint");
      expect(readFileSync(f.file)).toEqual(bytes);
      expect(readFileSync(marker, "utf8")).toBe(legacyMarker);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
}, 30000);

test("reports recorded failure and an interrupted pending transition without a lease", async () => {
  const f = fixture();
  try {
    const { db, journal } = f.open();
    try {
      journal.abort(journal.begin(candidate).id, "failed");
      expect(await f.status()).toMatchObject({
        selectedVersion: "1.19.3",
        lastFailure: { version: "1.20.0", reason: "failed" },
        nextAction: "inspect_failure",
      });
      journal.begin({ ...candidate, version: "1.20.1" });
      expect(await f.status()).toMatchObject({
        pendingVersion: "1.20.1",
        lease: "not_present",
        nextAction: "recovery_required",
      });
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
}, 30000);

test("a rolled-back native migration does not present its abandoned trial journal as a selected running version", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.close();
    const definition = Buffer.from("private original service definition");
    const record = createNativeMigrationRecord(f.config, {
      deviceId: "agt_fixture",
      baseline: candidate,
      legacy: {
        platform: "systemd-user",
        definition: definition.toString("base64"),
        definitionSha256: createHash("sha256").update(definition).digest("hex"),
        enabled: true,
      },
    });
    try {
      for (const phase of [
        "legacy_stopping",
        "legacy_stopped",
        "trial_starting",
        "trial_stopping",
        "trial_stopped",
        "legacy_restoring",
        "rolled_back",
      ] as const)
        record.advance(phase);
    } finally {
      record.close();
    }
    const status = await f.status();
    expect(status).toMatchObject({
      journal: "recorded",
      selectedVersion: null,
      previousVersion: null,
      pendingVersion: null,
      migration: { phase: "rolled_back", platform: "systemd-user" },
      connection: "not_verified",
      nextAction: "recovery_required",
    });
    expect(JSON.stringify(status)).not.toContain(definition.toString("base64"));
  } finally {
    f.cleanup();
  }
}, 30000);

test("refuses a changed enrollment or incomplete journal without creating or repairing data", async () => {
  const f = fixture();
  try {
    mkdirSync(f.directory, { recursive: true, mode: 0o700 });
    await expect(f.status()).rejects.toThrow();
    expect(existsSync(f.file)).toBe(false);
    const { db } = f.open();
    db.close();
    const config = JSON.parse(f.identity);
    config.controlPlanePublicKeyPem = generateEd25519PemKeyPair().publicKeyPem;
    writeFileSync(f.config, JSON.stringify(config));
    const bytes = readFileSync(f.file);
    await expect(f.status()).rejects.toThrow(/enrollment/i);
    expect(readFileSync(f.file)).toEqual(bytes);
  } finally {
    f.cleanup();
  }
}, 30000);

test("status distinguishes a matching native lease binding from live process proof", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.close();
    const marker = join(f.directory, "supervisor.lock");
    const record = {
      id: randomUUID(),
      pid: 123,
      startedAt: nowIso(),
      schema: 2,
      binding: {
        deviceId: "agt_fixture",
        enrollmentFingerprint: readSupervisorEnrollment(f.config).fingerprint,
        native: {
          kind: "systemd",
          scope: "user",
          unit: "ssh-mcp-pro-agent.service",
          group: "/user.slice/ssh-mcp-pro-agent.service",
          invocation: "a".repeat(32),
        },
      },
    };
    const bytes = JSON.stringify(record) + "\n";
    writeFileSync(marker, bytes, { mode: 0o600 });
    const status = await f.status();
    expect(status).toMatchObject({
      lease: "present_unverified",
      leaseBinding: "native_bound",
      recoveryLeaseId: record.id,
      nextAction: "wait_or_inspect",
      connection: "not_verified",
    });
    expect(JSON.stringify(status)).not.toContain(record.binding.enrollmentFingerprint);
    expect(JSON.stringify(status)).not.toContain(record.binding.native.invocation);
    expect(readFileSync(marker, "utf8")).toBe(bytes);
    record.binding.enrollmentFingerprint = "b".repeat(64);
    writeFileSync(marker, JSON.stringify(record));
    await expect(f.status()).rejects.toThrow(/lease.*enrollment/i);
  } finally {
    f.cleanup();
  }
}, 30000);

test("status rejects malformed and oversized lease records without modifying them", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.close();
    const marker = join(f.directory, "supervisor.lock");
    for (const bytes of [
      "not JSON",
      "x".repeat(8193),
      JSON.stringify({ id: randomUUID(), pid: 123, startedAt: nowIso(), schema: 2 }),
    ]) {
      writeFileSync(marker, bytes, { mode: 0o600 });
      await expect(f.status()).rejects.toThrow(/lease/i);
      expect(readFileSync(marker, "utf8")).toBe(bytes);
    }
  } finally {
    f.cleanup();
  }
}, 60_000);

test("status refuses a WAL journal without creating sidecars", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.exec("PRAGMA journal_mode=WAL");
    db.close();
    const bytes = readFileSync(f.file);
    expect(existsSync(f.file + "-wal")).toBe(false);
    expect(existsSync(f.file + "-shm")).toBe(false);
    await expect(f.status()).rejects.toThrow(/rollback journal mode/i);
    expect(existsSync(f.file + "-wal")).toBe(false);
    expect(existsSync(f.file + "-shm")).toBe(false);
    expect(readFileSync(f.file)).toEqual(bytes);
  } finally {
    f.cleanup();
  }
}, 30000);

test("status refuses unresolved journal sidecars without removing them", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.close();
    const bytes = readFileSync(f.file);
    const journalFile = f.file + "-journal";
    writeFileSync(journalFile, "unsettled", { mode: 0o600 });
    await expect(f.status()).rejects.toThrow(/settled.*journal/i);
    expect(readFileSync(journalFile, "utf8")).toBe("unsettled");
    expect(readFileSync(f.file)).toEqual(bytes);
  } finally {
    f.cleanup();
  }
}, 30000);

test("status refuses a WAL migration journal without creating sidecars", async () => {
  const f = fixture();
  try {
    const definition = Buffer.from("fixture native service");
    const record = createNativeMigrationRecord(f.config, {
      deviceId: "agt_fixture",
      baseline: candidate,
      legacy: {
        platform: "systemd-user",
        definition: definition.toString("base64"),
        definitionSha256: createHash("sha256").update(definition).digest("hex"),
        enabled: true,
      },
    });
    record.close();
    const path = join(f.root, "migration", "recovery.db");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL");
    db.close();
    const bytes = readFileSync(path);
    await expect(f.status()).rejects.toThrow(/rollback journal mode/i);
    expect(existsSync(path + "-wal")).toBe(false);
    expect(existsSync(path + "-shm")).toBe(false);
    expect(readFileSync(path)).toEqual(bytes);
    expect(existsSync(join(f.root, "updates"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30000);

test("owner recovery requires explicit maintenance and an exact lease ID", async () => {
  const f = fixture();
  try {
    for (const args of [
      ["update", "recover-systemd"],
      ["update", "recover-systemd", "--force", "all"],
      ["update", "recover-systemd", "--maintenance"],
    ]) {
      await expect(runAgentUpdateCommand(args, "1.19.3", f.config)).rejects.toThrow(/usage/i);
    }
    expect(existsSync(join(f.root, "updates"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 30000);

test("status distinguishes sealed Windows leases and other native identities without implying live ownership", async () => {
  const f = fixture();
  try {
    const { db } = f.open();
    db.close();
    const marker = join(f.directory, "supervisor.lock");
    const id = randomUUID();
    const windows = {
      kind: "windows-job",
      jobName: "Local\\ssh-mcp-pro-" + "a".repeat(32),
      session: { sessionId: 1, authenticationId: "b".repeat(16), userSid: "S-1-5-21-100" },
      logonProof: { ciphertext: "c".repeat(64), digest: "d".repeat(64) },
    };
    const linux = {
      kind: "systemd",
      scope: "user",
      unit: "ssh-mcp-pro-agent.service",
      group: "/user.slice/ssh-mcp-pro-agent.service",
      invocation: "b".repeat(32),
    };
    for (const [native, expected] of [
      [windows, id],
      [{ ...windows, session: undefined }, null],
      [{ ...windows, logonProof: undefined }, null],
      [{ ...linux, scope: "system" }, null],
      [{ ...linux, unit: "other.service", group: "/user.slice/other.service" }, null],
    ]) {
      const bytes = JSON.stringify({
        id,
        pid: 123,
        startedAt: nowIso(),
        schema: 2,
        binding: {
          deviceId: "agt_fixture",
          enrollmentFingerprint: readSupervisorEnrollment(f.config).fingerprint,
          native,
        },
      });
      writeFileSync(marker, bytes, { mode: 0o600 });
      expect(await f.status()).toMatchObject({
        leaseBinding: "native_bound",
        recoveryLeaseId: expected,
        connection: "not_verified",
      });
      expect(readFileSync(marker, "utf8")).toBe(bytes);
    }
  } finally {
    f.cleanup();
  }
}, 90_000);
