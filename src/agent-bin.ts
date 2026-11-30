#!/usr/bin/env node

import {
  runAgentCli,
  runAgentCliWithReconnect,
  RetryableAgentTransportError,
} from "./remote/agent-cli.js";

import { runSupervisedChild } from "./remote/agent-supervised-child.js";
import { retryableTransportExitCode } from "./remote/agent-runtime-exit.js";
import { runSystemdSupervisor } from "./remote/agent-systemd-supervisor.js";
import { runWindowsSupervisor } from "./remote/agent-windows-supervisor.js";

try {
  const args = process.argv.slice(2);
  const nonce = process.env.SSHAUTOMATOR_SUPERVISOR_NONCE;
  if (args[0] === "supervise-systemd" && nonce === undefined) {
    await runSystemdSupervisor(args.slice(1));
  } else if (args[0] === "supervise-windows" && nonce === undefined) {
    await runWindowsSupervisor(args.slice(1));
  } else if (nonce !== undefined && args.length === 1 && args[0] === "run") {
    await runSupervisedChild((state) => runAgentCli(args, state), nonce);
  } else {
    await runAgentCliWithReconnect(args);
  }
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(
    process.env.SSHAUTOMATOR_SUPERVISOR_NONCE !== undefined &&
      error instanceof RetryableAgentTransportError
      ? retryableTransportExitCode
      : 1,
  );
}
