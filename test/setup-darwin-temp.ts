import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

// macOS Unix-domain sockets are limited to 104 bytes, and the default
// /var/folders temp root is already too long for bridge sockets. Keep each
// Vitest worker under a short private /tmp directory instead.
if (process.platform === "darwin") {
  const root = join("/tmp", `ssh-mcp-vitest-${process.pid}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const canonical = realpathSync.native(root);
  for (const name of ["TMPDIR", "TMP", "TEMP"]) {
    process.env[name] = canonical;
  }
}
