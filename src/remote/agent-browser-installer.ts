import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupManagedBaseFiles,
  ensureLinuxManifestDir,
  ensureManagedBaseDirs,
  readManagedText,
  writeManagedText,
} from "./agent-browser-host-fs.js";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import {
  MANAGED_BROWSER_TARGETS,
  isValidChromiumExtensionId,
  isValidFirefoxExtensionId,
  planManagedBrowserHostRegistration,
  type ManagedBrowserTarget,
} from "./browser-native-manifest.js";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "./browser-protocol.js";

export interface BrowserRegistryAdapter {
  readDefault(key: string): string | undefined;
  writeDefault(key: string, value: string): void;
  deleteKey(key: string): void;
}

export interface BrowserInstallerEnv {
  platform?: "win32" | "linux";
  homeDir?: string;
  localAppData?: string;
  nodeExecutable?: string;
  hostScript?: string;
  packageVersion: string;
  registry?: BrowserRegistryAdapter;
}

export interface BrowserInstallTargetStatus {
  browser: ManagedBrowserTarget;
  installed: boolean;
  healthy: boolean;
  conflict: boolean;
  manifestFile: string;
  launcher: string;
  registryKey?: string | undefined;
  installedVersion?: string | undefined;
  agentVersion: string;
  issues: string[];
}

function windowsRegExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`;
  return path.win32.join(systemRoot, "System32", "reg.exe");
}

function parseRegSzDefault(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/u)) {
    const markerIndex = rawLine.indexOf("REG_SZ");
    if (markerIndex < 0) continue;
    const value = rawLine.slice(markerIndex + "REG_SZ".length).trim();
    if (value.length > 0) return value;
  }
  return undefined;
}

function defaultWindowsRegistry(): BrowserRegistryAdapter {
  const regExe = windowsRegExecutable();
  return {
    readDefault(key: string): string | undefined {
      try {
        const out = execFileSync(regExe, ["query", key, "/ve"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        return parseRegSzDefault(out);
      } catch {
        return undefined;
      }
    },
    writeDefault(key: string, value: string): void {
      execFileSync(regExe, ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    },
    deleteKey(key: string): void {
      try {
        execFileSync(regExe, ["delete", key, "/f"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        /* already absent */
      }
    },
  };
}

function defaultHostScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "browser-native-bin.js");
}

function resolveBaseDir(
  platform: "win32" | "linux",
  homeDir: string,
  localAppData?: string,
): string {
  if (platform === "win32") {
    const root =
      localAppData ?? process.env.LOCALAPPDATA ?? path.win32.join(homeDir, "AppData", "Local");
    return path.win32.join(root, "ssh-mcp-pro", "browser-host");
  }
  return path.posix.join(homeDir, ".local", "share", "ssh-mcp-pro", "browser-host");
}

function resolveEnv(input: BrowserInstallerEnv) {
  const platform = input.platform ?? (process.platform === "win32" ? "win32" : "linux");
  if (platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    throw new Error("Refusing to register user-scoped browser native host as root");
  }
  const homeDir = input.homeDir ?? os.homedir();
  const nodeExecutable = input.nodeExecutable ?? process.execPath;
  const hostScript = input.hostScript ?? defaultHostScript();
  const baseDir = resolveBaseDir(platform, homeDir, input.localAppData);
  const registry = platform === "win32" ? (input.registry ?? defaultWindowsRegistry()) : undefined;
  return {
    platform,
    homeDir,
    localAppData: input.localAppData,
    baseDir,
    nodeExecutable,
    hostScript,
    registry,
    packageVersion: input.packageVersion,
  };
}

function normalizeTargets(browserArg?: string): ManagedBrowserTarget[] {
  if (!browserArg || browserArg === "all") {
    return ["chrome", "edge", "chromium", "firefox"];
  }
  const items = browserArg
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const targets: ManagedBrowserTarget[] = [];
  for (const item of items) {
    if (!MANAGED_BROWSER_TARGETS.includes(item as ManagedBrowserTarget)) {
      throw new Error(
        `Unsupported browser "${item}". Expected chrome, edge, chromium, chrome-for-testing, firefox, or all.`,
      );
    }
    if (!targets.includes(item as ManagedBrowserTarget)) targets.push(item as ManagedBrowserTarget);
  }
  return targets;
}

function readMetadataVersion(baseDir: string): string | undefined {
  const raw = readManagedText(path.join(baseDir, "host-metadata.json"));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function isManagedManifestContent(raw: string | undefined, expectedLauncher: string): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; path?: unknown };
    return parsed.name === BROWSER_NATIVE_HOST_NAME && parsed.path === expectedLauncher;
  } catch {
    return false;
  }
}

function extensionIdsForBrowser(
  browser: ManagedBrowserTarget,
  explicitIds?: readonly string[],
): string[] {
  if (browser === "firefox") {
    const ids = explicitIds?.filter(isValidFirefoxExtensionId) ?? [];
    return ids.length > 0 ? ids : [BROWSER_FIREFOX_EXTENSION_ID];
  }
  const ids = explicitIds?.filter(isValidChromiumExtensionId) ?? [];
  return ids.length > 0 ? ids : [BROWSER_CHROMIUM_DEV_EXTENSION_ID];
}

function inspectSingleTarget(
  env: ReturnType<typeof resolveEnv>,
  browser: ManagedBrowserTarget,
  installedVersion: string | undefined,
  extensionIds?: readonly string[],
): BrowserInstallTargetStatus {
  const plan = planManagedBrowserHostRegistration({
    platform: env.platform,
    browser,
    baseDir: env.baseDir,
    homeDir: env.homeDir,
    nodeExecutable: env.nodeExecutable,
    hostScript: env.hostScript,
    extensionIds: extensionIdsForBrowser(browser, extensionIds),
  });
  const issues: string[] = [];
  let conflict = false;
  const launcherContent = readManagedText(plan.launcher);
  const manifestContent = readManagedText(plan.manifestFile);
  if (launcherContent === undefined) issues.push("launcher_missing");
  if (manifestContent === undefined) {
    issues.push("manifest_missing");
  } else if (!isManagedManifestContent(manifestContent, plan.launcher)) {
    conflict = true;
    issues.push("foreign_manifest_conflict");
  }
  if (env.platform === "win32" && plan.registryKey && env.registry) {
    const regVal = env.registry.readDefault(plan.registryKey);
    if (!regVal) {
      issues.push("registry_missing");
    } else if (regVal.toLowerCase() !== plan.manifestFile.toLowerCase()) {
      conflict = true;
      issues.push("foreign_registry_conflict");
    }
  }
  if (installedVersion && installedVersion !== env.packageVersion) {
    issues.push(`version_mismatch:${installedVersion}->${env.packageVersion}`);
  }
  const installed =
    manifestContent !== undefined && (!plan.registryKey || !issues.includes("registry_missing"));
  return {
    browser,
    installed,
    healthy: installed && issues.length === 0,
    conflict,
    manifestFile: plan.manifestFile,
    launcher: plan.launcher,
    registryKey: plan.registryKey,
    installedVersion,
    agentVersion: env.packageVersion,
    issues,
  };
}

export function inspectBrowserHostStatus(
  envInput: BrowserInstallerEnv,
  browserArg?: string,
  extensionIds?: readonly string[],
): BrowserInstallTargetStatus[] {
  const env = resolveEnv(envInput);
  const targets = normalizeTargets(browserArg);
  const installedVersion = readMetadataVersion(env.baseDir);
  return targets.map((browser) =>
    inspectSingleTarget(env, browser, installedVersion, extensionIds),
  );
}

function targetAction(
  unchanged: boolean,
  previouslyInstalled: boolean,
): "unchanged" | "installed" | "upgraded" {
  if (unchanged) return "unchanged";
  return previouslyInstalled ? "upgraded" : "installed";
}

function installSingleTarget(
  env: ReturnType<typeof resolveEnv>,
  browser: ManagedBrowserTarget,
  prev: BrowserInstallTargetStatus | undefined,
  extensionIds: readonly string[] | undefined,
  pathsToVerify: Map<string, "directory" | "file">,
) {
  const plan = planManagedBrowserHostRegistration({
    platform: env.platform,
    browser,
    baseDir: env.baseDir,
    homeDir: env.homeDir,
    nodeExecutable: env.nodeExecutable,
    hostScript: env.hostScript,
    extensionIds: extensionIdsForBrowser(browser, extensionIds),
  });
  const unchanged =
    prev?.healthy === true &&
    readManagedText(plan.manifestFile) === plan.manifest &&
    readManagedText(plan.launcher) === plan.wrapper;
  if (!unchanged) {
    if (env.platform === "linux") ensureLinuxManifestDir(env.homeDir, browser);
    writeManagedText(plan.launcher, plan.wrapper, env.platform === "win32" ? 0o600 : 0o700);
    writeManagedText(plan.manifestFile, plan.manifest, 0o600);
    pathsToVerify.set(path.dirname(plan.manifestFile), "directory");
    pathsToVerify.set(plan.launcher, "file");
    pathsToVerify.set(plan.manifestFile, "file");
    if (env.platform === "win32" && plan.registryKey && env.registry) {
      env.registry.writeDefault(plan.registryKey, plan.manifestFile);
    }
  }
  return {
    browser,
    action: targetAction(unchanged, prev?.installed === true),
    manifestFile: plan.manifestFile,
    launcher: plan.launcher,
    registryKey: plan.registryKey,
  };
}

export function installBrowserHost(
  envInput: BrowserInstallerEnv,
  options: {
    browser?: string | undefined;
    extensionIds?: readonly string[] | undefined;
    checkOnly?: boolean | undefined;
  } = {},
): {
  mode: "check" | "install";
  platform: "win32" | "linux";
  version: string;
  targets: Array<{
    browser: ManagedBrowserTarget;
    action: "unchanged" | "installed" | "upgraded" | "would_install";
    manifestFile: string;
    launcher: string;
    registryKey?: string | undefined;
  }>;
} {
  const env = resolveEnv(envInput);
  const targets = normalizeTargets(options.browser);
  const statuses = inspectBrowserHostStatus(envInput, options.browser, options.extensionIds);
  const conflicted = statuses.find((item) => item.conflict);
  if (conflicted) {
    throw new Error(
      `Conflicting native host registration detected for ${conflicted.browser}; refusing to overwrite a foreign host.`,
    );
  }
  if (options.checkOnly) {
    return {
      mode: "check",
      platform: env.platform,
      version: env.packageVersion,
      targets: statuses.map((item) => ({
        browser: item.browser,
        action: item.healthy ? "unchanged" : "would_install",
        manifestFile: item.manifestFile,
        launcher: item.launcher,
        registryKey: item.registryKey,
      })),
    };
  }
  ensureManagedBaseDirs(env.platform, env.homeDir, env.localAppData);
  const pathsToVerify = new Map<string, "directory" | "file">();
  pathsToVerify.set(path.dirname(env.baseDir), "directory");
  pathsToVerify.set(env.baseDir, "directory");
  const results = targets.map((browser) =>
    installSingleTarget(
      env,
      browser,
      statuses.find((item) => item.browser === browser),
      options.extensionIds,
      pathsToVerify,
    ),
  );
  const markerPath = path.join(env.baseDir, "host-metadata.json");
  writeManagedText(
    markerPath,
    JSON.stringify({ version: env.packageVersion, updatedAt: new Date().toISOString() }, null, 2) +
      "\n",
    0o600,
  );
  pathsToVerify.set(markerPath, "file");
  assertPrivateSupervisorPaths(
    [...pathsToVerify.entries()].map(([targetPath, kind]) => ({ path: targetPath, kind })),
  );
  return { mode: "install", platform: env.platform, version: env.packageVersion, targets: results };
}

function uninstallSingleTarget(
  env: ReturnType<typeof resolveEnv>,
  browser: ManagedBrowserTarget,
): "removed" | "conflict" {
  const plan = planManagedBrowserHostRegistration({
    platform: env.platform,
    browser,
    baseDir: env.baseDir,
    homeDir: env.homeDir,
    nodeExecutable: env.nodeExecutable,
    hostScript: env.hostScript,
  });
  if (env.platform === "win32" && plan.registryKey && env.registry) {
    const current = env.registry.readDefault(plan.registryKey);
    if (current && current.toLowerCase() !== plan.manifestFile.toLowerCase()) {
      return "conflict";
    }
    if (current) env.registry.deleteKey(plan.registryKey);
  }
  const manifestContent = readManagedText(plan.manifestFile);
  if (manifestContent !== undefined) {
    if (!isManagedManifestContent(manifestContent, plan.launcher)) {
      return "conflict";
    }
    rmSync(plan.manifestFile, { force: true });
  }
  return "removed";
}

export function uninstallBrowserHost(
  envInput: BrowserInstallerEnv,
  browserArg?: string,
): { removed: ManagedBrowserTarget[]; skippedConflicts: ManagedBrowserTarget[] } {
  const env = resolveEnv(envInput);
  const targets = normalizeTargets(browserArg);
  const removed: ManagedBrowserTarget[] = [];
  const skippedConflicts: ManagedBrowserTarget[] = [];
  for (const browser of targets) {
    if (uninstallSingleTarget(env, browser) === "conflict") skippedConflicts.push(browser);
    else removed.push(browser);
  }
  const remaining = inspectBrowserHostStatus(envInput, "all").some(
    (item) => item.installed && !item.conflict,
  );
  if (!remaining) cleanupManagedBaseFiles(env.baseDir);
  return { removed, skippedConflicts };
}

function parseBrowserArgs(argv: string[]) {
  const [, subcommand = "status", ...rest] = argv;
  let browser: string | undefined;
  const extensionIds: string[] = [];
  let checkOnly = false;
  const queue = [...rest];
  while (queue.length > 0) {
    const arg = queue.shift();
    if (arg === "--browser") browser = queue.shift();
    else if (arg === "--extension-id") {
      const id = queue.shift();
      if (id) extensionIds.push(id);
    } else if (arg === "--check") {
      checkOnly = true;
    }
  }
  return { subcommand, browser, extensionIds, checkOnly };
}

export function runAgentBrowserCommand(
  argv: string[],
  packageVersion: string,
): Record<string, unknown> {
  const { subcommand, browser, extensionIds, checkOnly } = parseBrowserArgs(argv);
  const env: BrowserInstallerEnv = { packageVersion };
  switch (subcommand) {
    case "install":
      return installBrowserHost(env, {
        browser,
        extensionIds: extensionIds.length > 0 ? extensionIds : undefined,
        checkOnly,
      });
    case "status":
      return {
        version: packageVersion,
        targets: inspectBrowserHostStatus(env, browser, extensionIds),
      };
    case "uninstall":
      return uninstallBrowserHost(env, browser);
    default:
      throw new Error(
        "Usage: ssh-mcp-pro-agent browser <install|status|uninstall> [--browser chrome|edge|chromium|firefox|all] [--extension-id <id>] [--check]",
      );
  }
}
