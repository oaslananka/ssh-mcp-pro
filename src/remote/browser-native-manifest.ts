import { isAbsolute, posix, win32 } from "node:path";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "./browser-protocol.js";

export type ManagedBrowserTarget =
  "chrome" | "edge" | "chromium" | "chrome-for-testing" | "firefox";

export const MANAGED_BROWSER_TARGETS: readonly ManagedBrowserTarget[] = [
  "chrome",
  "edge",
  "chromium",
  "chrome-for-testing",
  "firefox",
] as const;

const CHROMIUM_EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;
const FIREFOX_EXTENSION_ID_PATTERN = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/u;

export function isValidChromiumExtensionId(id: string): boolean {
  return CHROMIUM_EXTENSION_ID_PATTERN.test(id);
}

export function isValidFirefoxExtensionId(id: string): boolean {
  return FIREFOX_EXTENSION_ID_PATTERN.test(id);
}

export function browserEngineForTarget(target: ManagedBrowserTarget): "chromium" | "gecko" {
  return target === "firefox" ? "gecko" : "chromium";
}

function assertSafeAbsolutePath(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    !(isAbsolute(value) || posix.isAbsolute(value) || win32.isAbsolute(value)) ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw new Error(`Invalid ${label}`);
  }
}

/**
 * Generate production host manifests pinned to explicit extension IDs (never wildcards).
 */
export function makeManagedBrowserHostManifest(
  engine: "chromium" | "gecko",
  executable: string,
  extensionIds?: readonly string[],
) {
  assertSafeAbsolutePath(executable, "native messaging host destination");
  const base = {
    name: BROWSER_NATIVE_HOST_NAME,
    description: "SSH MCP Pro consent-based browser control host",
    path: executable,
    type: "stdio",
  } as const;
  if (engine === "chromium") {
    const ids =
      extensionIds && extensionIds.length > 0
        ? [...new Set(extensionIds)]
        : [BROWSER_CHROMIUM_DEV_EXTENSION_ID];
    for (const id of ids) {
      if (!isValidChromiumExtensionId(id)) {
        throw new Error(`Invalid Chromium extension ID: ${id}`);
      }
    }
    return {
      ...base,
      allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
    };
  }
  const ids =
    extensionIds && extensionIds.length > 0
      ? [...new Set(extensionIds)]
      : [BROWSER_FIREFOX_EXTENSION_ID];
  for (const id of ids) {
    if (!isValidFirefoxExtensionId(id)) {
      throw new Error(`Invalid Firefox extension ID: ${id}`);
    }
  }
  return { ...base, allowed_extensions: ids };
}

export function windowsRegistryKeyForBrowser(target: ManagedBrowserTarget): string {
  switch (target) {
    case "chrome":
    case "chrome-for-testing":
      return `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${BROWSER_NATIVE_HOST_NAME}`;
    case "edge":
      return `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${BROWSER_NATIVE_HOST_NAME}`;
    case "chromium":
      return `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${BROWSER_NATIVE_HOST_NAME}`;
    case "firefox":
      return `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${BROWSER_NATIVE_HOST_NAME}`;
  }
}

function linuxBrowserDirectory(target: ManagedBrowserTarget): string {
  switch (target) {
    case "chrome":
      return "google-chrome";
    case "chrome-for-testing":
      return "google-chrome-for-testing";
    case "chromium":
      return "chromium";
    case "edge":
      return "microsoft-edge";
    case "firefox":
      return "mozilla";
  }
}

export function planManagedBrowserHostRegistration(options: {
  platform: "win32" | "linux";
  browser: ManagedBrowserTarget;
  baseDir: string;
  homeDir: string;
  nodeExecutable: string;
  hostScript: string;
  extensionIds?: readonly string[];
}) {
  assertSafeAbsolutePath(options.baseDir, "managed host directory");
  assertSafeAbsolutePath(options.homeDir, "home directory");
  assertSafeAbsolutePath(options.nodeExecutable, "node executable");
  assertSafeAbsolutePath(options.hostScript, "native host script");
  const engine = browserEngineForTarget(options.browser);
  if (options.platform === "win32") {
    const launcher = win32.join(options.baseDir, "host.cmd");
    const manifestFile = win32.join(options.baseDir, `${BROWSER_NATIVE_HOST_NAME}.${engine}.json`);
    const wrapper = `@echo off\r\n"${options.nodeExecutable}" "${options.hostScript}" %*\r\n`;
    const manifest =
      JSON.stringify(
        makeManagedBrowserHostManifest(engine, launcher, options.extensionIds),
        null,
        2,
      ) + "\n";
    return {
      engine,
      launcher,
      manifestFile,
      wrapper,
      manifest,
      registryKey: windowsRegistryKeyForBrowser(options.browser),
    };
  }
  const launcher = posix.join(options.baseDir, "host.sh");
  const manifestDirectory =
    options.browser === "firefox"
      ? posix.join(options.homeDir, ".mozilla", "native-messaging-hosts")
      : posix.join(
          options.homeDir,
          ".config",
          linuxBrowserDirectory(options.browser),
          "NativeMessagingHosts",
        );
  const manifestFile = posix.join(manifestDirectory, `${BROWSER_NATIVE_HOST_NAME}.json`);
  const wrapper = `#!/bin/sh\nexec ${posixQuote(options.nodeExecutable)} ${posixQuote(options.hostScript)} "$@"\n`;
  const manifest =
    JSON.stringify(
      makeManagedBrowserHostManifest(engine, launcher, options.extensionIds),
      null,
      2,
    ) + "\n";
  return {
    engine,
    launcher,
    manifestFile,
    wrapper,
    manifest,
    registryKey: undefined,
  };
}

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
