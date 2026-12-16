import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { preparePrivateWindowsDirectory } from "./agent-windows-private-directory.js";
import { ensurePemKeyPair } from "./crypto.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";

export function assertWindowsEnrollmentStorage(config: string, key: string): void {
  if (process.platform !== "win32") return;
  assertPrivateSupervisorPaths([
    { path: dirname(resolve(config)), kind: "directory" },
    { path: key, kind: "file" },
    { path: config, kind: "file" },
  ]);
}

export function prepareAgentEnrollmentKey(config: string, key: string) {
  if (process.platform === "win32") {
    const directory = dirname(resolve(config));
    preparePrivateWindowsDirectory(directory, "enrollment");
    const existing = [key, config].filter((file) => lstatSync(file, { throwIfNoEntry: false }));
    assertPrivateSupervisorPaths(existing.map((path) => ({ path, kind: "file" })));
  }
  const pair = ensurePemKeyPair(key);
  if (process.platform === "win32") assertPrivateSupervisorPaths([{ path: key, kind: "file" }]);
  return pair;
}
