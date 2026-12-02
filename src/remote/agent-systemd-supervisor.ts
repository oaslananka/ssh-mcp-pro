import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createSystemdContainment } from "./agent-systemd-containment.js";
import { runLocalSupervisor } from "./agent-supervisor-service.js";
import { assertNoKnownAgents } from "./agent-systemd-process-scan.js";
import { consumeSystemdRecoveryRequest } from "./agent-supervisor-recovery-request.js";
import { readSupervisorEnrollment } from "./agent-supervisor-enrollment.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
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

function consumeRecovery(configPath: string, deviceId: string): string | undefined {
  return consumeSystemdRecoveryRequest(join(dirname(configPath), "updates", "supervisor"), () => {
    assertPrivateSupervisorPaths([
      { path: dirname(configPath), kind: "directory" },
      { path: configPath, kind: "file" },
    ]);
    return readSupervisorEnrollment(configPath, deviceId);
  });
}

const defaults = {
  createContainment: createSystemdContainment,
  assertNoSystemService,
  consumeRecovery,
  assertNoOtherAgents: () => {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Native Linux user identity unavailable");
    assertNoKnownAgents(uid);
  },
  run: runLocalSupervisor,
  report: (state: string) => process.stdout.write("Supervisor: " + state + "\n"),
};

/** Internal guarded entrypoint, not a service installer. Only an explicitly
 * configured existing Linux user unit can invoke it; legacy migration and
 * external process ownership must be resolved by the operator first. */
export async function runSystemdSupervisor(
  argv: string[],
  overrides: Partial<typeof defaults> = {},
): Promise<void> {
  const deps = { ...defaults, ...overrides };
  const last = argv.at(-1);
  const explicitRecovery = last?.startsWith("--recover-lease=")
    ? last.slice("--recover-lease=".length)
    : undefined;
  if (
    explicitRecovery !== undefined &&
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(explicitRecovery)
  )
    throw new Error(
      "Usage: supervise-systemd DEVICE VERSION SHA256 SOURCE_SHA [--offline] [--recover-lease=UUID]",
    );
  const options = parseSupervisorArguments(
    explicitRecovery === undefined ? argv : argv.slice(0, -1),
    "supervise-systemd",
  );
  const containment = deps.createContainment("user", unit);
  deps.assertNoSystemService();
  const configPath = resolve(
    process.env.SSHAUTOMATOR_AGENT_CONFIG ?? join(homedir(), ".sshautomator", "agent.json"),
  );
  const requested = deps.consumeRecovery(configPath, options.deviceId);
  if (requested && explicitRecovery) throw new Error("Conflicting recovery authorizations");
  const expectedId = requested ?? explicitRecovery;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await deps.run({
      ...options,
      configPath,
      containment,
      ...(expectedId === undefined
        ? {}
        : {
            recovery: {
              expectedId,
              proveOwnership: (previous) =>
                containment.assertRecoveryOwnership(previous, () => {
                  deps.assertNoSystemService();
                  deps.assertNoOtherAgents();
                }),
            },
          }),
      signal: controller.signal,
      report: deps.report,
    });
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
