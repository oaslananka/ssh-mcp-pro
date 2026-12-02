import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { readLegacyPrivateFile } from "./agent-legacy-package-backup.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import type { StagedReference } from "./agent-update-journal.js";

const stateSchema = z.strictObject({
  schema: z.literal(1),
  deviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/u),
  jobName: z.string().regex(/^Local\\ssh-mcp-pro-[a-f0-9]{32}$/u),
  pid: z.number().int().positive().max(0xffffffff),
  hostPid: z.number().int().positive().max(0xffffffff),
  baseline: z.strictObject({
    kind: z.literal("staged"),
    version: z.string().min(1).max(128),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
  }),
  phase: z.enum(["connecting", "ready", "retrying", "draining", "stopped"]),
});
export type WindowsSupervisorState = z.infer<typeof stateSchema>;
type JobEvidence = { flags: number; assigned: number; pids: number[]; consolePids: number[] };
function statePath(configPath: string) {
  const config = resolve(configPath);
  assertPrivateSupervisorPaths([
    { path: dirname(config), kind: "directory" },
    { path: config, kind: "file" },
  ]);
  return join(dirname(config), "windows-supervisor-state.json");
}
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
export function readWindowsSupervisorState(configPath: string): WindowsSupervisorState | null {
  const path = statePath(configPath);
  if (!exists(path)) return null;
  assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  return stateSchema.parse(JSON.parse(readLegacyPrivateFile(path, 4096).toString("utf8")));
}
/** Called only after the native supervisor has opened its exclusive store.
 * Atomic local observation, not a server-provided or remotely writable signal. */
export function publishWindowsSupervisorState(
  configPath: string,
  state: WindowsSupervisorState,
): void {
  const path = statePath(configPath),
    temp = path + "." + randomUUID() + ".tmp";
  const bytes = JSON.stringify(stateSchema.parse(state));
  if (exists(path)) assertPrivateSupervisorPaths([{ path, kind: "file" }]);
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    assertPrivateSupervisorPaths([{ path: temp, kind: "file" }]);
    renameSync(temp, path);
  } finally {
    if (exists(temp)) unlinkSync(temp);
  }
}
export function matchesWindowsReadiness(
  state: WindowsSupervisorState,
  deviceId: string,
  baseline: StagedReference,
  enginePid: number,
  job: JobEvidence,
): boolean {
  if (
    state.phase !== "ready" ||
    state.deviceId !== deviceId ||
    state.hostPid !== enginePid ||
    state.pid === enginePid
  )
    return false;
  if (
    state.baseline.version !== baseline.version ||
    state.baseline.sha256 !== baseline.sha256 ||
    state.baseline.sourceSha !== baseline.sourceSha
  )
    return false;
  const pids = new Set(job.pids);
  if (
    job.flags !== 0x2000 ||
    pids.size !== job.assigned ||
    !pids.has(enginePid) ||
    !pids.has(state.pid)
  )
    return false;
  return job.pids.some(
    (pid) => pid !== enginePid && pid !== state.pid && !job.consolePids.includes(pid),
  );
}
