import { opendirSync } from "node:fs";
import path from "node:path";
import { assertPrivateSupervisorPaths } from "./remote/agent-supervisor-permissions.js";

type HostedPaths = { directory: string; database: string; controlKey: string; jwtKey: string };
type DataState = { present: number; empty: boolean };

/** Inspect only a pre-provisioned owner-controlled directory. No state is
 * created by preflight. The existing native ACL, ownership, hardlink and
 * redirected-path checks enforce the same boundary as agent storage. */
export function inspectHostedData({
  directory,
  database,
  controlKey,
  jwtKey,
}: HostedPaths): DataState {
  try {
    assertPrivateSupervisorPaths([{ path: directory, kind: "directory" }]);
    const entries = opendirSync(directory);
    const wanted = new Set([
      path.basename(database),
      path.basename(controlKey),
      path.basename(jwtKey),
    ]);
    let empty = true;
    let present = 0;
    try {
      for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
        empty = false;
        if (!wanted.has(entry.name)) continue;
        if (!entry.isFile()) throw new Error("Hosted data requires regular files");
        present++;
      }
    } finally {
      entries.closeSync();
    }
    if (present === wanted.size) {
      assertPrivateSupervisorPaths([
        { path: database, kind: "file" },
        { path: controlKey, kind: "file" },
        { path: jwtKey, kind: "file" },
      ]);
    }
    return { present, empty };
  } catch {
    throw new Error(
      "Hosted data directory or file is inaccessible or invalid; provision private storage first",
    );
  }
}
