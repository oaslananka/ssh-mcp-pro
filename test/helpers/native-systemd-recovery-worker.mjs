// Test-only worker: genuine systemd containment, fixture artifact provenance.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSystemdContainment } from "../../dist/remote/agent-systemd-containment.js";
import { assertNoKnownAgents } from "../../dist/remote/agent-systemd-process-scan.js";
import { runLocalSupervisor } from "../../dist/remote/agent-supervisor-service.js";

const [root, unit, expectedId] = process.argv.slice(2);
const configPath = join(root, "agent.json");
const deviceId = JSON.parse(readFileSync(configPath, "utf8")).agentId;
const baseline = JSON.parse(readFileSync(join(root, "baseline.json"), "utf8"));
const controller = new AbortController();
process.on("SIGTERM", () => controller.abort());

async function verifyFixture(filename, sha256, sourceSha) {
  if (
    sha256 !== baseline.sha256 ||
    sourceSha !== baseline.sourceSha ||
    createHash("sha256").update(readFileSync(filename)).digest("hex") !== sha256
  )
    throw new Error("Fixture runtime identity mismatch");
}

try {
  if (process.platform !== "linux" || !unit.startsWith("ssh-mcp-crash-fixture-"))
    throw new Error("Only a test fixture unit is supported");
  const containment = createSystemdContainment("user", unit);
  await runLocalSupervisor({
    configPath,
    deviceId,
    baseline,
    containment,
    verification: verifyFixture,
    signal: controller.signal,
    report: (state) => {
      if (state === "ready") writeFileSync(join(root, "worker-ready"), "ready", { mode: 0o600 });
      if (state === "stopped")
        writeFileSync(join(root, "worker-stopped"), "stopped", { mode: 0o600 });
    },
    ...(expectedId
      ? {
          recovery: {
            expectedId,
            proveOwnership: (previous) =>
              containment.assertRecoveryOwnership(previous, () =>
                assertNoKnownAgents(process.getuid()),
              ),
          },
        }
      : {}),
  });
} catch (error) {
  writeFileSync(join(root, "worker-error"), String(error), { mode: 0o600 });
  process.exitCode = 1;
}
