import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSystemdContainment } from "./agent-systemd-containment.js";
import { runLocalSupervisor } from "./agent-supervisor-service.js";
import { parseSupervisorArguments } from "./agent-supervisor-arguments.js";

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

/** Internal guarded entrypoint, not a service installer. Only an explicitly
 * configured existing Linux user unit can invoke it; legacy migration and
 * external process ownership must be resolved by the operator first. */
export async function runSystemdSupervisor(argv: string[], deps = defaults): Promise<void> {
  const options = parseSupervisorArguments(argv, "supervise-systemd");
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
