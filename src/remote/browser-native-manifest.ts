import { isAbsolute, posix } from "node:path";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "./browser-protocol.js";

/**
 * Generate host manifests for a status-only prototype. The caller is pinned
 * to the fixed local development extension, never a wildcard or model input.
 */
export function makeBrowserNativeHostManifest(engine: string, executable: string) {
  if (
    (engine !== "chromium" && engine !== "gecko") ||
    typeof executable !== "string" ||
    !(isAbsolute(executable) || posix.isAbsolute(executable)) ||
    executable.includes("\0") ||
    executable.includes("\r") ||
    executable.includes("\n")
  )
    throw new Error("Invalid native messaging host destination");
  const base = {
    name: BROWSER_NATIVE_HOST_NAME,
    description: "SSH MCP Pro local connectivity test (browser access disabled)",
    path: executable,
    type: "stdio",
  } as const;
  return engine === "chromium"
    ? {
        ...base,
        allowed_origins: ["chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID + "/"],
      }
    : { ...base, allowed_extensions: [BROWSER_FIREFOX_EXTENSION_ID] };
}

function posixQuote(argument: string): string {
  return "'" + argument.replaceAll("'", String.raw`'\''`) + "'";
}

function chromiumProfileDirectory(browser: string): string {
  switch (browser) {
    case "chrome":
      return "google-chrome";
    case "chrome-for-testing":
      return "google-chrome-for-testing";
    case "chromium":
      return "chromium";
    default:
      throw new Error("Unsupported Chromium browser");
  }
}

/** Exact user-scoped paths; no registry/system install and no wildcard IDs. */
export function planLinuxBrowserStatusRegistration(
  browser: string,
  home: string,
  nodeExecutable: string,
  hostScript: string,
) {
  if (
    !["chromium", "chrome", "chrome-for-testing", "firefox"].includes(browser) ||
    ![home, nodeExecutable, hostScript].every(
      (value) =>
        typeof value === "string" &&
        isAbsolute(value) &&
        !value.includes("\0") &&
        !value.includes("\r") &&
        !value.includes("\n"),
    )
  )
    throw new Error("Invalid Linux native status host input");
  const launcher = posix.join(home, ".local", "share", "ssh-mcp-pro", "status-host", "host.sh");
  const chromiumDirectory = browser === "firefox" ? undefined : chromiumProfileDirectory(browser);
  const manifestDirectory =
    chromiumDirectory === undefined
      ? posix.join(home, ".mozilla", "native-messaging-hosts")
      : posix.join(home, ".config", chromiumDirectory, "NativeMessagingHosts");
  const manifestFile = posix.join(manifestDirectory, BROWSER_NATIVE_HOST_NAME + ".json");
  const wrapper =
    "#!/bin/sh\nexec " + posixQuote(nodeExecutable) + " " + posixQuote(hostScript) + ' "$@"\n';
  const manifest =
    JSON.stringify(
      makeBrowserNativeHostManifest(browser === "firefox" ? "gecko" : "chromium", launcher),
      null,
      2,
    ) + "\n";
  return { launcher, manifestFile, wrapper, manifest, chromiumDirectory };
}
