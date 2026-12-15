import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { ManagedBrowserTarget } from "./browser-native-manifest.js";

const MAX_MANAGED_FILE_BYTES = 64 * 1024;
type LiteralManagedFile =
  | "host.cmd"
  | "host.sh"
  | "host-metadata.json"
  | "io.github.oaslananka.ssh_mcp_pro.json"
  | "io.github.oaslananka.ssh_mcp_pro.chromium.json"
  | "io.github.oaslananka.ssh_mcp_pro.gecko.json";

function withDirectory<T>(dirPath: string, fn: () => T): T {
  const previous = process.cwd();
  process.chdir(dirPath);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

function openLiteral(file: LiteralManagedFile, flags: number, mode?: number): number {
  switch (file) {
    case "host.cmd":
      return openSync("host.cmd", flags, mode);
    case "host.sh":
      return openSync("host.sh", flags, mode);
    case "host-metadata.json":
      return openSync("host-metadata.json", flags, mode);
    case "io.github.oaslananka.ssh_mcp_pro.json":
      return openSync("io.github.oaslananka.ssh_mcp_pro.json", flags, mode);
    case "io.github.oaslananka.ssh_mcp_pro.chromium.json":
      return openSync("io.github.oaslananka.ssh_mcp_pro.chromium.json", flags, mode);
    case "io.github.oaslananka.ssh_mcp_pro.gecko.json":
      return openSync("io.github.oaslananka.ssh_mcp_pro.gecko.json", flags, mode);
  }
}

function literalFileFor(filePath: string): LiteralManagedFile {
  const base = path.win32.basename(filePath.replaceAll("/", "\\"));
  switch (base) {
    case "host.cmd":
    case "host.sh":
    case "host-metadata.json":
    case "io.github.oaslananka.ssh_mcp_pro.json":
    case "io.github.oaslananka.ssh_mcp_pro.chromium.json":
    case "io.github.oaslananka.ssh_mcp_pro.gecko.json":
      return base;
    default:
      throw new Error(`Unsupported managed host file: ${base}`);
  }
}

/** Race-free FD-based reader that rejects symlinks and oversized files. */
export function readManagedText(filePath: string): string | undefined {
  const dir = path.dirname(filePath);
  const literal = literalFileFor(filePath);
  try {
    return withDirectory(dir, () => {
      const fd = openLiteral(literal, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_MANAGED_FILE_BYTES) return undefined;
        const buf = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          const n = readSync(fd, buf, offset, stat.size - offset, offset);
          if (n === 0) break;
          offset += n;
        }
        return buf.subarray(0, offset).toString("utf8");
      } finally {
        closeSync(fd);
      }
    });
  } catch {
    return undefined;
  }
}

/** Race-free FD-based writer refusing symlinks at open time. */
export function writeManagedText(filePath: string, content: string, mode: number): void {
  const dir = path.dirname(filePath);
  const literal = literalFileFor(filePath);
  withDirectory(dir, () => {
    const fd = openLiteral(
      literal,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error("Target is not a regular file");
      const bytes = Buffer.from(content, "utf8");
      let written = 0;
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written, bytes.length - written);
      }
    } finally {
      closeSync(fd);
    }
  });
}

export function ensureManagedBaseDirs(
  platform: "win32" | "linux",
  homeDir: string,
  localAppData?: string,
): void {
  const root =
    platform === "win32"
      ? (localAppData ?? process.env.LOCALAPPDATA ?? path.win32.join(homeDir, "AppData", "Local"))
      : homeDir;
  withDirectory(root, () => {
    if (platform === "win32") {
      mkdirSync("ssh-mcp-pro", { recursive: true, mode: 0o700 });
      mkdirSync("ssh-mcp-pro/browser-host", { recursive: true, mode: 0o700 });
      return;
    }
    mkdirSync(".local/share/ssh-mcp-pro/browser-host", { recursive: true, mode: 0o700 });
  });
}

export function ensureLinuxManifestDir(homeDir: string, browser: ManagedBrowserTarget): void {
  withDirectory(homeDir, () => {
    switch (browser) {
      case "firefox":
        mkdirSync(".mozilla/native-messaging-hosts", { recursive: true, mode: 0o700 });
        break;
      case "chrome":
        mkdirSync(".config/google-chrome/NativeMessagingHosts", { recursive: true, mode: 0o700 });
        break;
      case "chrome-for-testing":
        mkdirSync(".config/google-chrome-for-testing/NativeMessagingHosts", {
          recursive: true,
          mode: 0o700,
        });
        break;
      case "chromium":
        mkdirSync(".config/chromium/NativeMessagingHosts", { recursive: true, mode: 0o700 });
        break;
      case "edge":
        mkdirSync(".config/microsoft-edge/NativeMessagingHosts", { recursive: true, mode: 0o700 });
        break;
    }
  });
}

export function cleanupManagedBaseFiles(baseDir: string): void {
  try {
    withDirectory(baseDir, () => {
      rmSync("host.cmd", { force: true });
      rmSync("host.sh", { force: true });
      rmSync("host-metadata.json", { force: true });
    });
  } catch {
    /* directory absent */
  }
}
