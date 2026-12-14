#!/usr/bin/env node
// Native messaging stdout is reserved exclusively for framed messages.
import { runBrowserNativeHost } from "./remote/agent-browser-native-host.js";

try {
  await runBrowserNativeHost(process.argv.slice(2));
} catch {
  // Never include a token, a URL or page data in native host diagnostics.
  process.stderr.write("Browser native host unavailable or unauthorized\n");
  process.exitCode = 1;
}
