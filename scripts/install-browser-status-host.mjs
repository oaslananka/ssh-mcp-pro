#!/usr/bin/env node
/**
 * Explicit, Linux-user-only registration for the disconnected status test.
 * Never installs browser permissions, changes a system manifest or replaces
 * another host. Future production installation needs a separate review.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modes = new Set(["chromium", "chrome", "chrome-for-testing", "firefox"]);

export function privateDirectory(parent, segment) {
  if (
    typeof segment !== "string" ||
    !/^[A-Za-z0-9._-]{1,128}$/u.test(segment) ||
    segment === "." ||
    segment === ".."
  ) {
    throw new Error("Invalid native host directory segment");
  }
  const path = join(parent, segment);
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o022) !== 0 ||
    realpathSync(path) !== path
  )
    throw new Error("Native host directory is not a private user-owned location");
  return path;
}

export function unchangedOrCreate(file, content, mode) {
  let existing;
  try {
    existing = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("Unsafe existing native host file");
  }
  if (existing !== undefined) {
    try {
      const stat = fstatSync(existing);
      const expected = Buffer.from(content, "utf8");
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid() ||
        (stat.mode & 0o7777) !== mode ||
        stat.size !== expected.length
      ) {
        throw new Error("Conflicting native host registration; refusing to replace it");
      }
      // Read only the expected bytes plus one, even if the file grows.
      const actual = Buffer.alloc(expected.length + 1);
      let length = 0;
      while (length < actual.length) {
        const bytes = readSync(existing, actual, length, actual.length - length, length);
        if (bytes === 0) break;
        length += bytes;
      }
      if (length !== expected.length || !actual.subarray(0, length).equals(expected)) {
        throw new Error("Conflicting native host registration; refusing to replace it");
      }
    } finally {
      closeSync(existing);
    }
    return false;
  }
  // Atomically create without following a symlink and never overwrite.
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  // Requested mode plus umask is restrictive; never chmod a path after creation.
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || !modes.has(args[0]) || !["--check", "--install"].includes(args[1])) {
    throw new Error(
      "Usage: node scripts/install-browser-status-host.mjs chromium|chrome|chrome-for-testing|firefox --check|--install",
    );
  }
  if (process.platform !== "linux" || process.getuid?.() === undefined || process.getuid() === 0)
    throw new Error("Linux user-only host registration supported");
  const home = realpathSync(homedir());
  const owner = lstatSync(home);
  if (!owner.isDirectory() || owner.uid !== process.getuid() || (owner.mode & 0o022) !== 0) {
    throw new Error("Home must be user-owned and not writable by other users");
  }
  const node = realpathSync(process.execPath);
  const source = realpathSync(join(project, "dist/remote/../browser-native-bin.js"));
  if (!lstatSync(source).isFile()) throw new Error("Build the native host first");
  const { planLinuxBrowserStatusRegistration } =
    await import("../dist/remote/browser-native-manifest.js");
  const r = planLinuxBrowserStatusRegistration(args[0], home, node, source);
  if (args[1] === "--check") {
    console.log("Linux user-only status host target: " + r.manifestFile);
    console.log("No registration changes performed");
    return;
  }
  // Always write inside explicit user-owned directories, no system locations.
  const local = privateDirectory(home, ".local");
  const share = privateDirectory(local, "share");
  const app = privateDirectory(share, "ssh-mcp-pro");
  privateDirectory(app, "status-host");
  if (args[0] === "firefox") {
    const mozilla = privateDirectory(home, ".mozilla");
    privateDirectory(mozilla, "native-messaging-hosts");
  } else {
    const config = privateDirectory(home, ".config");
    const browserDirectory = privateDirectory(config, r.chromiumDirectory);
    privateDirectory(browserDirectory, "NativeMessagingHosts");
  }
  unchangedOrCreate(r.launcher, r.wrapper, 0o700);
  unchangedOrCreate(r.manifestFile, r.manifest, 0o600);
  console.log("Local status host registered for " + args[0] + " only");
  console.log("Browser actions and page access remain disabled");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Native host registration failed");
    process.exitCode = 1;
  });
}
