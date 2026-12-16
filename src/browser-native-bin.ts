#!/usr/bin/env node
// Native messaging stdout is reserved exclusively for framed messages.
import { runBrowserNativeHostWithDiagnostics } from "./remote/agent-browser-native-host.js";

const ok = await runBrowserNativeHostWithDiagnostics(process.argv.slice(2));
if (!ok) {
  // Never include a token, a URL or page data in native host diagnostics.
  process.stderr.write("Browser native host unavailable or unauthorized\n");
  process.exitCode = 1;
}
