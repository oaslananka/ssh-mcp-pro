#!/usr/bin/env node
// Native messaging stdout is reserved exclusively for framed messages.
import { homedir } from "node:os";
import { join } from "node:path";
import { diagnoseUnavailableBridge } from "./remote/agent-browser-diagnostics.js";
import { runBrowserNativeHost, validatedNativeCaller } from "./remote/agent-browser-native-host.js";
import { encodeNativeMessage } from "./remote/browser-native-framing.js";
import { BROWSER_PROTOCOL_VERSION } from "./remote/browser-protocol.js";
import { installedPackageVersion } from "./remote/package-version.js";

const callerArgs = process.argv.slice(2);
const configFile =
  process.env.SSHAUTOMATOR_AGENT_CONFIG ?? join(homedir(), ".sshautomator", "agent.json");

try {
  await runBrowserNativeHost(callerArgs, configFile);
} catch {
  // Only report a fixed, closed diagnostic code to a verified caller; never
  // include paths, tokens, URLs, or exception text in native host output.
  if (validatedNativeCaller(callerArgs)) {
    const reason = diagnoseUnavailableBridge(configFile, {
      packageVersion: installedPackageVersion(),
    });
    const frame = encodeNativeMessage({
      type: "bridge.diagnostic",
      protocol: BROWSER_PROTOCOL_VERSION,
      available: false,
      reason,
    });
    await new Promise<void>((resolve) => {
      process.stdout.write(frame, () => resolve());
    });
  }
  process.stderr.write("Browser native host unavailable or unauthorized\n");
  process.exitCode = 1;
}
