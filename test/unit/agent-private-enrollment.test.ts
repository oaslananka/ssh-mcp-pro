import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ensurePemKeyPair } from "../../src/remote/crypto.js";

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
