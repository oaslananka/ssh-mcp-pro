import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// macOS tmpdir is typically /var/folders/..., and /var is a firmlink to
// /private/var. Canonicalize the process temp root so fixtures, realpath
// results, and supervisor path checks all see the same directory.
if (process.platform === "darwin") {
  const canonical = realpathSync.native(tmpdir());
  for (const name of ["TMPDIR", "TMP", "TEMP"]) {
    process.env[name] = canonical;
  }
}
