import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSystemdContainment } from "./agent-systemd-containment.js";
import { runLocalSupervisor } from "./agent-supervisor-service.js";
import { compareAgentVersion } from "./package-version.js";

const unit = "ssh-mcp-pro-agent.service";

function assertNoSystemService(): void {
  const result = execFileSync(
    "/usr/bin/systemctl",
    [
      "--system",
      "show",
      "--no-pager",
      "--property=LoadState",
      "--property=ActiveState",
      "--",
      unit,
    ],
    {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const lines = result.trim().split(/\r?\n/u);
  if (!lines.includes("LoadState=not-found") || !lines.includes("ActiveState=inactive"))
    throw new Error("A system agent service exists; resolve native ownership before migration");
}

const defaults = {
  createContainment: createSystemdContainment,
  assertNoSystemService,
  run: runLocalSupervisor,
  report: (state: string) => process.stdout.write("Supervisor: " + state + "\n"),
};

function parseArguments(argv: string[]) {
  const [deviceId, version, sha256, sourceSha, mode] = argv;
  if (
    (argv.length !== 4 && argv.length !== 5) ||
    !deviceId ||
    deviceId.length > 256 ||
    !/^[a-zA-Z0-9_-]+$/u.test(deviceId) ||
    !version ||
    compareAgentVersion(version, version) !== "same_as_server" ||
    !sha256 ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    !sourceSha ||
    !/^[a-f0-9]{40}$/u.test(sourceSha) ||
    (mode !== undefined && mode !== "--offline")
  )
    throw new Error("Usage: supervise-systemd DEVICE VERSION SHA256 SOURCE_SHA [--offline]");
  return {
    deviceId,
    baseline: { kind: "staged" as const, version, sha256, sourceSha },
    verification: { mode: mode === "--offline" ? ("offline" as const) : ("online" as const) },
  };
}

/** Internal guarded entrypoint, not a service installer. Only an explicitly
 * configured existing Linux user unit can invoke it; legacy migration and
 * external process ownership must be resolved by the operator first. */
export async function runSystemdSupervisor(argv: string[], deps = defaults): Promise<void> {
  const options = parseArguments(argv);
  const containment = deps.createContainment("user", unit);
  deps.assertNoSystemService();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await deps.run({
      ...options,
      configPath:
        process.env.SSHAUTOMATOR_AGENT_CONFIG ?? join(homedir(), ".sshautomator", "agent.json"),
      containment,
      signal: controller.signal,
      report: deps.report,
    });
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
