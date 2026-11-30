#!/usr/bin/env node

import {
  runAgentCli,
  runAgentCliWithReconnect,
  RetryableAgentTransportError,
} from "./remote/agent-cli.js";

import { runSupervisedChild } from "./remote/agent-supervised-child.js";
import { retryableTransportExitCode } from "./remote/agent-runtime-exit.js";

try {
  const args = process.argv.slice(2);
  const nonce = process.env.SSHAUTOMATOR_SUPERVISOR_NONCE;
  if (nonce !== undefined && args.length === 1 && args[0] === "run") {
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
