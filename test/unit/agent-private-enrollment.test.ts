import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  statSync,
  realpathSync,
  existsSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { privateLeaseFixture } from "../helpers/private-supervisor-fixture.js";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ensurePemKeyPair } from "../../src/remote/crypto.js";
import {
  prepareAgentEnrollmentKey,
  assertWindowsEnrollmentStorage,
} from "../../src/remote/agent-enrollment-storage.js";
import { assertPrivateSupervisorPaths } from "../../src/remote/agent-supervisor-permissions.js";

test.skipIf(process.platform === "win32")(
  "first enrollment signing key creates a private parent directory",
  () => {
    const root = mkdtempSync(join(tmpdir(), "ssh-private-enrollment-"));
    try {
      const dir = join(root, ".sshautomator");
      ensurePemKeyPair(join(dir, "agent-ed25519.json"));
      expect(statSync(dir).mode & 0o077).toBe(0);
      expect(statSync(join(dir, "agent-ed25519.json")).mode & 0o077).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("agent enrollment prepares a private signing key directory", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ssh-enrollment-storage-"));
  try {
    const dir = join(root, "private Türkçe & [fixture] ' storage");
    const config = join(dir, "agent.json");
    const key = join(dir, "agent-ed25519.json");
    const pair = prepareAgentEnrollmentKey(config, key);
    expect(pair.publicKeyPem).toContain("PUBLIC KEY");
    assertPrivateSupervisorPaths([
      { path: dir, kind: "directory" },
      { path: key, kind: "file" },
    ]);
    writeFileSync(config, "fixture", { mode: 0o600 });
    assertWindowsEnrollmentStorage(config, key);
    expect(prepareAgentEnrollmentKey(config, key).publicKeyPem).toBe(pair.publicKeyPem);
    expect(readFileSync(config, "utf8")).toBe("fixture");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "win32")(
  "does not change or write credentials to an existing invalid enrollment path",
  () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ssh-enrollment-invalid-"));
    try {
      const directory = join(root, "blocked");
      // A file cannot be accepted as an enrollment directory, irrespective of ACL.
      writeFileSync(directory, "preserve", { mode: 0o600 });
      const config = join(directory, "agent.json");
      const key = join(directory, "agent-ed25519.json");
      expect(() => prepareAgentEnrollmentKey(config, key)).toThrow();
      expect(readFileSync(directory, "utf8")).toBe("preserve");
      expect(existsSync(key)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

test.skipIf(process.platform !== "win32")(
  "rejects an existing enrollment directory with an untrusted ACL without changing it",
  () => {
    const root = privateLeaseFixture("ssh-enrollment-acl-reject-");
    try {
      // Grant read access only to this empty, disposable test directory.
      // No credentials or sensitive files exist in this fixture.
      execFileSync(
        join(process.env.SystemRoot!, "System32", "icacls.exe"),
        [root, "/grant", "*S-1-1-0:(R)"],
        { stdio: "pipe", windowsHide: true, timeout: 10000 },
      );
      const config = join(root, "agent.json");
      const key = join(root, "agent-ed25519.json");
      const before = () => assertPrivateSupervisorPaths([{ path: root, kind: "directory" }]);
      expect(before).toThrow(/private/i);
      expect(() => prepareAgentEnrollmentKey(config, key)).toThrow(/private/i);
      expect(before).toThrow(/private/i);
      expect(existsSync(key)).toBe(false);
      expect(existsSync(config)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
