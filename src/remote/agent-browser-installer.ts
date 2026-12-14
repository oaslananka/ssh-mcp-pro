import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const HOST_MARKER_FILE = "host-metadata.json";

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

function defaultWindowsRegistry(): BrowserRegistryAdapter {
  return {
    readDefault(key: string): string | undefined {
      try {
        const out = execFileSync("reg.exe", ["query", key, "/ve"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        const match = /REG_SZ\s+(.+)$/mu.exec(out);
        return match?.[1]?.trim();
      } catch {
        return undefined;
      }
    },
    writeDefault(key: string, value: string): void {
      execFileSync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    },
    deleteKey(key: string): void {
      try {
        execFileSync("reg.exe", ["delete", key, "/f"], {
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
  env: Required<Pick<BrowserInstallerEnv, "platform" | "homeDir">> & BrowserInstallerEnv,
): string {
  if (env.platform === "win32") {
    const root =
      env.localAppData ??
      process.env.LOCALAPPDATA ??
      path.win32.join(env.homeDir, "AppData", "Local");
    return path.win32.join(root, "ssh-mcp-pro", "browser-host");
  }
  return path.posix.join(env.homeDir, ".local", "share", "ssh-mcp-pro", "browser-host");
}

function resolveEnv(input: BrowserInstallerEnv) {
  const platform = input.platform ?? (process.platform === "win32" ? "win32" : "linux");
  if (platform !== "win32" && platform !== "linux") {
    throw new Error("Native browser host installer supports Windows and Linux");
  }
  if (platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    throw new Error("Refusing to register user-scoped browser native host as root");
  }
  const homeDir = input.homeDir ?? realpathSync(os.homedir());
  const nodeExecutable = input.nodeExecutable ?? realpathSync(process.execPath);
  const hostScript = input.hostScript ?? defaultHostScript();
  const baseDir = resolveBaseDir({ ...input, platform, homeDir });
  const registry = platform === "win32" ? (input.registry ?? defaultWindowsRegistry()) : undefined;
  return {
    platform,
    homeDir,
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
  const file = path.join(baseDir, HOST_MARKER_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function isManagedManifest(filePath: string, expectedLauncher: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { name?: unknown; path?: unknown };
    return parsed.name === BROWSER_NATIVE_HOST_NAME && parsed.path === expectedLauncher;
  } catch {
    return false;
  }
}

function ensurePrivateDirectory(dirPath: string, verify = true): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (verify) assertPrivateSupervisorPaths([{ path: dirPath, kind: "directory" }]);
}

function writeManagedFile(filePath: string, content: string, mode: number, verify = true): void {
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to follow symbolic link at ${filePath}`);
  }
  writeFileSync(filePath, content, { encoding: "utf8", mode });
  if (verify) assertPrivateSupervisorPaths([{ path: filePath, kind: "file" }]);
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

export function inspectBrowserHostStatus(
  envInput: BrowserInstallerEnv,
  browserArg?: string,
  extensionIds?: readonly string[],
): BrowserInstallTargetStatus[] {
  const env = resolveEnv(envInput);
  const targets = normalizeTargets(browserArg);
  const installedVersion = readMetadataVersion(env.baseDir);
  return targets.map((browser) => {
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
    const launcherExists = existsSync(plan.launcher);
    const manifestExists = existsSync(plan.manifestFile);
    if (!launcherExists) issues.push("launcher_missing");
    if (!manifestExists) {
      issues.push("manifest_missing");
    } else if (!isManagedManifest(plan.manifestFile, plan.launcher)) {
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
    const installed = manifestExists && (!plan.registryKey || !issues.includes("registry_missing"));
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
  });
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
    existsSync(plan.manifestFile) &&
    readFileSync(plan.manifestFile, "utf8") === plan.manifest &&
    existsSync(plan.launcher) &&
    readFileSync(plan.launcher, "utf8") === plan.wrapper;
  if (!unchanged) {
    ensurePrivateDirectory(path.dirname(plan.manifestFile), false);
    writeManagedFile(plan.launcher, plan.wrapper, env.platform === "win32" ? 0o600 : 0o700, false);
    writeManagedFile(plan.manifestFile, plan.manifest, 0o600, false);
    pathsToVerify.set(path.dirname(plan.manifestFile), "directory");
    pathsToVerify.set(plan.launcher, "file");
    pathsToVerify.set(plan.manifestFile, "file");
    if (env.platform === "win32" && plan.registryKey && env.registry) {
      env.registry.writeDefault(plan.registryKey, plan.manifestFile);
    }
  }
  const action: "unchanged" | "installed" | "upgraded" = unchanged
    ? "unchanged"
    : prev?.installed
      ? "upgraded"
      : "installed";
  return {
    browser,
    action,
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
  if (!existsSync(env.hostScript)) {
    throw new Error(`Native host entry point missing: ${env.hostScript}`);
  }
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
  const pathsToVerify = new Map<string, "directory" | "file">();
  ensurePrivateDirectory(path.dirname(env.baseDir), false);
  ensurePrivateDirectory(env.baseDir, false);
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
  const markerPath = path.join(env.baseDir, HOST_MARKER_FILE);
  writeManagedFile(
    markerPath,
    JSON.stringify({ version: env.packageVersion, updatedAt: new Date().toISOString() }, null, 2) +
      "\n",
    0o600,
    false,
  );
  pathsToVerify.set(markerPath, "file");
  assertPrivateSupervisorPaths(
    [...pathsToVerify.entries()].map(([targetPath, kind]) => ({ path: targetPath, kind })),
  );
  return { mode: "install", platform: env.platform, version: env.packageVersion, targets: results };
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
        skippedConflicts.push(browser);
        continue;
      }
      if (current) env.registry.deleteKey(plan.registryKey);
    }
    if (existsSync(plan.manifestFile)) {
      if (!isManagedManifest(plan.manifestFile, plan.launcher)) {
        skippedConflicts.push(browser);
        continue;
      }
      rmSync(plan.manifestFile, { force: true });
    }
    removed.push(browser);
  }
  const allTargets = normalizeTargets("all");
  const remaining = inspectBrowserHostStatus(envInput, "all").some(
    (item) => item.installed && !item.conflict && allTargets.includes(item.browser),
  );
  if (!remaining && existsSync(env.baseDir)) {
    for (const file of ["host.cmd", "host.sh", HOST_MARKER_FILE]) {
      const target = path.join(env.baseDir, file);
      if (existsSync(target)) rmSync(target, { force: true });
    }
  }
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
