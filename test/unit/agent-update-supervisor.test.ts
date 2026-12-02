import { DatabaseSync } from "node:sqlite";
import { describe, expect, test, vi } from "vitest";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";
import {
  RuntimeSupervisor,
  type RuntimeProcess,
  type RuntimeDriver,
} from "../../src/remote/agent-update-supervisor.js";
import { generateEd25519PemKeyPair, nowIso, signEnvelope } from "../../src/remote/crypto.js";

const baseline = { kind: "legacy" as const, version: "1.19.3" };
const target = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const keys = generateEd25519PemKeyPair();
function fixture() {
  const db = new DatabaseSync(":memory:");
  const journal = new RuntimeUpdateJournal(db, "agt_fixture", baseline);
  const events: string[] = [];
  let failure: "none" | "forged" | "busy" | "uncertain" | "rollback" | "baseline" = "none";
  let running = 0;
  const driver: RuntimeDriver = {
    ensureExclusive: vi.fn(async () => {}),
    prepare: vi.fn(async (reference) => ({
      reference,
      launch: (nonce) => {
        const version = reference.version;
        events.push("start:" + version);
        if (++running !== 1) throw new Error("overlapping agents");
        const process: RuntimeProcess = {
          ready: async () => {
            const proof = {
              type: "agent.ready.proof",
              agent_id: "agt_fixture",
              agent_version: version,
              hello_nonce: nonce,
              issued_at: nowIso(),
              signature: "",
            };
            proof.signature = signEnvelope(proof, keys.privateKeyPem);
            if ((failure === "forged" || failure === "rollback") && version === target.version)
              proof.signature = "bad";
            if (
              failure === "rollback" &&
              version === baseline.version &&
              events.filter((e) => e === "start:" + version).length > 1
            )
              proof.signature = "bad";
            if (failure === "baseline" && version === baseline.version) proof.signature = "bad";
            return proof;
          },
          waitForExit: async () => null,
          drainAndStop: async (mode) => {
            if (mode === "shutdown") events.push("shutdown");
            events.push("stop:" + version);
            if (failure === "busy" && version === baseline.version) return "busy";
            if (failure === "uncertain" && version === baseline.version)
              throw new Error("uncertain stop");
            running--;
            return "stopped";
          },
        };
        return process;
      },
    })),
  };
  const supervisor = new RuntimeSupervisor(journal, driver, "agt_fixture", keys.publicKeyPem);
  return {
    db,
    journal,
    events,
    driver,
    supervisor,
    fail: (value: typeof failure) => {
      failure = value;
    },
    running: () => running,
  };
}
describe("safe runtime supervisor", () => {
  test("starts and confirms a newer candidate only after the old process exits", async () => {
    const f = fixture();
    try {
      await f.supervisor.start();
      expect(await f.supervisor.update(target)).toBe("updated");
      expect(f.events).toEqual(["start:1.19.3", "stop:1.19.3", "start:1.20.0"]);
      expect(f.journal.read()).toMatchObject({ active: target, previous: baseline, pending: null });
      expect(f.running()).toBe(1);
    } finally {
      f.db.close();
    }
  });
  test("rejects a forged readiness proof and restores the previous process", async () => {
    const f = fixture();
    try {
      await f.supervisor.start();
      f.fail("forged");
      expect(await f.supervisor.update(target)).toBe("rolled_back");
      expect(f.events).toEqual([
        "start:1.19.3",
        "stop:1.19.3",
        "start:1.20.0",
        "stop:1.20.0",
        "start:1.19.3",
      ]);
      expect(f.journal.read()).toMatchObject({
        active: baseline,
        pending: null,
        failure: { candidate: target, reason: "failed" },
      });
      expect(f.running()).toBe(1);
    } finally {
      f.db.close();
    }
  });
  test("defers updates when the old process has active work", async () => {
    const f = fixture();
    try {
      await f.supervisor.start();
      f.fail("busy");
      expect(await f.supervisor.update(target)).toBe("deferred");
      expect(f.events).toEqual(["start:1.19.3", "stop:1.19.3"]);
      expect(f.journal.read()).toMatchObject({ active: baseline, pending: null });
      expect(f.running()).toBe(1);
    } finally {
      f.db.close();
    }
  });
  test("does not start a second agent when process exit is uncertain", async () => {
    const f = fixture();
    try {
      await f.supervisor.start();
      f.fail("uncertain");
      await expect(f.supervisor.update(target)).rejects.toThrow("uncertain stop");
      expect(f.events).toEqual(["start:1.19.3", "stop:1.19.3"]);
      expect(f.journal.read().pending?.candidate).toEqual(target);
      expect(f.running()).toBe(1);
    } finally {
      f.db.close();
    }
  });
  test("recovers interrupted metadata only after exclusive process ownership and baseline readiness", async () => {
    const f = fixture();
    try {
      f.journal.begin(target);
      await f.supervisor.start();
      expect(f.driver.ensureExclusive).toHaveBeenCalledTimes(1);
      expect(f.events).toEqual(["start:1.19.3"]);
      expect(f.journal.read()).toMatchObject({
        active: baseline,
        pending: null,
        failure: { reason: "interrupted" },
      });
    } finally {
      f.db.close();
    }
  });
  test("does not claim rollback when the recovered process cannot authenticate", async () => {
    const f = fixture();
    try {
      await f.supervisor.start();
      f.fail("rollback");
      await expect(f.supervisor.update(target)).rejects.toThrow(/readiness/i);
      expect(f.journal.read().pending?.candidate).toEqual(target);
      expect(f.journal.read().active).toEqual(baseline);
    } finally {
      f.db.close();
    }
  });
  test("cannot start without exclusive ownership", async () => {
    const f = fixture();
    try {
      vi.mocked(f.driver.ensureExclusive).mockRejectedValueOnce(new Error("already running"));
      await expect(f.supervisor.start()).rejects.toThrow("already running");
      expect(f.events).toEqual([]);
    } finally {
      f.db.close();
    }
  });
});

test("does not allow an update after initial readiness failed", async () => {
  const f = fixture();
  try {
    f.fail("baseline");
    await expect(f.supervisor.start()).rejects.toThrow(/readiness/i);
    await expect(f.supervisor.update(target)).rejects.toThrow(/confirmed/i);
    expect(f.events).toEqual(["start:1.19.3"]);
    expect(f.journal.read().pending).toBeNull();
  } finally {
    f.db.close();
  }
});

test("explicit stop closes admission while a deferred update uses a non-disruptive drain", async () => {
  const f = fixture();
  try {
    await f.supervisor.start();
    f.fail("busy");
    expect(await f.supervisor.update(target)).toBe("deferred");
    expect(f.events).not.toContain("shutdown");
    expect(await f.supervisor.stop()).toBe("busy");
    expect(f.events).toContain("shutdown");
    f.fail("none");
    expect(await f.supervisor.stop()).toBe("stopped");
  } finally {
    f.db.close();
  }
});
