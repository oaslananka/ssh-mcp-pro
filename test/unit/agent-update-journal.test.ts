import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { RuntimeUpdateJournal } from "../../src/remote/agent-update-journal.js";

const baseline = { kind: "legacy" as const, version: "1.19.3" };
const target = {
  kind: "staged" as const,
  version: "1.20.0",
  sha256: "a".repeat(64),
  sourceSha: "b".repeat(40),
};
const next = { ...target, version: "1.20.1", sha256: "c".repeat(64) };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ssh-update-journal-"));
  const path = join(root, "journal.db");
  const connections: DatabaseSync[] = [];
  function open() {
    const db = new DatabaseSync(path);
    connections.push(db);
    return new RuntimeUpdateJournal(db, "agt_fixture", baseline);
  }
  return {
    open,
    closeAll() {
      for (const db of connections.splice(0)) db.close();
    },
    cleanup() {
      for (const db of connections.splice(0)) db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("durable runtime selection journal", () => {
  test("persists the confirmed runtime and pending candidate across reopening without selecting the candidate", () => {
    const f = fixture();
    try {
      const journal = f.open();
      expect(journal.read()).toMatchObject({ active: baseline, pending: null, previous: null });
      const attempt = journal.begin(target);
      expect(attempt.candidate).toEqual(target);
      f.closeAll();
      expect(f.open().read()).toMatchObject({ active: baseline, pending: attempt, previous: null });
    } finally {
      f.cleanup();
    }
  });
  test("aborts an interrupted transition after reopen, retaining the confirmed runtime", () => {
    const f = fixture();
    try {
      const attempt = f.open().begin(target);
      f.closeAll();
      const reopened = f.open();
      const state = reopened.abort(attempt.id, "interrupted");
      expect(state).toMatchObject({
        active: baseline,
        pending: null,
        failure: { candidate: target, reason: "interrupted" },
      });
      expect(f.open().read()).toEqual(state);
    } finally {
      f.cleanup();
    }
  });
  test("rejects a mismatched confirmation and commits only the exact pending identity", () => {
    const f = fixture();
    try {
      const journal = f.open();
      const attempt = journal.begin(target);
      expect(() => journal.confirm(attempt.id, { ...target, sha256: "d".repeat(64) })).toThrow(
        /match/i,
      );
      expect(() => journal.confirm("stale", target)).toThrow(/match/i);
      expect(journal.read()).toMatchObject({ active: baseline, pending: attempt });
      const state = journal.confirm(attempt.id, target);
      expect(state).toMatchObject({ active: target, previous: baseline, pending: null });
      expect(f.open().read()).toEqual(state);
      expect(() => journal.confirm(attempt.id, target)).toThrow(/match/i);
    } finally {
      f.cleanup();
    }
  });
  test("competing journal writers cannot replace a pending transition", () => {
    const f = fixture();
    try {
      const first = f.open();
      const second = f.open();
      const attempt = first.begin(target);
      expect(() => second.begin(next)).toThrow(/pending/i);
      expect(() => second.abort("stale", "failed")).toThrow(/match/i);
      expect(second.read().pending).toEqual(attempt);
    } finally {
      f.cleanup();
    }
  });
  test("rejects downgrades, same-version candidates and path-like versions", () => {
    const f = fixture();
    try {
      const journal = f.open();
      for (const version of ["1.19.2", "1.19.3", "../escape"]) {
        expect(() => journal.begin({ ...target, version })).toThrow();
      }
      expect(journal.read().pending).toBeNull();
    } finally {
      f.cleanup();
    }
  });
  test("retains a confirmed staged runtime when a subsequent trial fails", () => {
    const f = fixture();
    try {
      const journal = f.open();
      const first = journal.begin(target);
      journal.confirm(first.id, target);
      const second = journal.begin(next);
      expect(journal.abort(second.id, "failed")).toMatchObject({
        active: target,
        previous: baseline,
        pending: null,
        failure: { candidate: next, reason: "failed" },
      });
    } finally {
      f.cleanup();
    }
  });
  test("refuses an existing journal belonging to another device", () => {
    const db = new DatabaseSync(":memory:");
    try {
      new RuntimeUpdateJournal(db, "agt_fixture", baseline);
      expect(() => new RuntimeUpdateJournal(db, "agt_other", baseline)).toThrow(/device/i);
    } finally {
      db.close();
    }
  });
});

test("rejects malformed persisted state instead of silently resetting the journal", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const journal = new RuntimeUpdateJournal(db, "agt_fixture", baseline);
    db.prepare("UPDATE runtime_update_state SET state = ? WHERE id = 1").run("{}");
    expect(() => journal.read()).toThrow();
    expect(() => new RuntimeUpdateJournal(db, "agt_fixture", baseline)).toThrow();
    expect(db.prepare("SELECT state FROM runtime_update_state WHERE id = 1").get()?.state).toBe(
      "{}",
    );
  } finally {
    db.close();
  }
});
