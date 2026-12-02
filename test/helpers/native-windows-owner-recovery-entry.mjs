// Fixture-only bundle; never packaged or published.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runWindowsSupervisor } from "../../src/remote/agent-windows-supervisor.js";
import { runLocalSupervisor } from "../../src/remote/agent-supervisor-service.js";
import { runAgentCli } from "../../src/remote/agent-cli.js";
import { runSupervisedChild } from "../../src/remote/agent-supervised-child.js";

const args = process.argv.slice(2);
const nonce = process.env.SSHAUTOMATOR_SUPERVISOR_NONCE;
const root = dirname(process.env.SSHAUTOMATOR_AGENT_CONFIG);
try {
  if (args[0] === "supervise-windows" && nonce === undefined) {
    const baseline = JSON.parse(readFileSync(join(root, "baseline.json"), "utf8"));
    await runWindowsSupervisor(args.slice(1), {
      run: (options) =>
        runLocalSupervisor({
          ...options,
          verification: async (filename, sha256, sourceSha) => {
            if (
              sha256 !== baseline.sha256 ||
              sourceSha !== baseline.sourceSha ||
              createHash("sha256").update(readFileSync(filename)).digest("hex") !== sha256
            )
              throw new Error("Fixture runtime identity mismatch");
          },
        }),
      report: (state) => {
        if (state === "ready" || state === "stopped")
          writeFileSync(join(root, "worker-" + state), state, { mode: 0o600, flag: "wx" });
      },
    });
  } else if (args[0] === "run" && nonce !== undefined) {
    await runSupervisedChild((state) => runAgentCli(args, state), nonce);
  } else {
    throw new Error("Unsupported fixture entrypoint");
  }
} catch (error) {
  if (nonce === undefined)
    writeFileSync(join(root, "worker-error"), String(error), { mode: 0o600, flag: "wx" });
  process.exitCode = 1;
}
