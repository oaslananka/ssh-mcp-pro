import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { preparePrivateWindowsDirectory } from "./agent-windows-private-directory.js";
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

/** Keep metadata inspection on the same closed filename set as openLiteral. */
function statLiteral(file: LiteralManagedFile) {
  switch (file) {
    case "host.cmd":
      return lstatSync("host.cmd");
    case "host.sh":
      return lstatSync("host.sh");
    case "host-metadata.json":
      return lstatSync("host-metadata.json");
    case "io.github.oaslananka.ssh_mcp_pro.json":
      return lstatSync("io.github.oaslananka.ssh_mcp_pro.json");
    case "io.github.oaslananka.ssh_mcp_pro.chromium.json":
      return lstatSync("io.github.oaslananka.ssh_mcp_pro.chromium.json");
    case "io.github.oaslananka.ssh_mcp_pro.gecko.json":
      return lstatSync("io.github.oaslananka.ssh_mcp_pro.gecko.json");
  }
}

/** A redirected entry is present, not absent; callers must still validate it. */
export function managedFileExists(filePath: string): boolean {
  const literal = literalFileFor(filePath);
  try {
    withDirectory(path.dirname(filePath), () => statLiteral(literal));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function verifyManagedDescriptor(fd: number, literal: LiteralManagedFile): number {
  const opened = fstatSync(fd);
  const current = statLiteral(literal);
  if (
    !opened.isFile() ||
    !current.isFile() ||
    opened.nlink !== 1 ||
    current.nlink !== 1 ||
    opened.dev !== current.dev ||
    opened.ino !== current.ino ||
    opened.size > MAX_MANAGED_FILE_BYTES ||
    (process.platform !== "win32" &&
      (opened.uid !== process.getuid?.() || (opened.mode & 0o077) !== 0))
  ) {
    throw new Error("Managed host file must be private, regular, and unlinked");
  }
  return opened.size;
}

/** Bounded descriptor reader: reject redirected, shared, or oversized files. */
export function readManagedText(filePath: string): string | undefined {
  const dir = path.dirname(filePath);
  const literal = literalFileFor(filePath);
  try {
    return withDirectory(dir, () => {
      const fd = openLiteral(
        literal,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        verifyManagedDescriptor(fd, literal);
        const buf = Buffer.alloc(MAX_MANAGED_FILE_BYTES + 1);
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(fd, buf, offset, buf.length - offset, offset);
          if (n === 0) break;
          offset += n;
        }
        if (offset > MAX_MANAGED_FILE_BYTES) return undefined;
        return buf.subarray(0, offset).toString("utf8");
      } finally {
        closeSync(fd);
      }
    });
  } catch {
    return undefined;
  }
}

/** Validate the opened object before truncating or writing any data. */
export function writeManagedText(filePath: string, content: string, mode: number): void {
  const dir = path.dirname(filePath);
  const literal = literalFileFor(filePath);
  withDirectory(dir, () => {
    const fd = openLiteral(
      literal,
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      mode,
    );
    try {
      verifyManagedDescriptor(fd, literal);
      const bytes = Buffer.from(content, "utf8");
      if (bytes.length > MAX_MANAGED_FILE_BYTES) throw new Error("Managed host file too large");
      ftruncateSync(fd, 0);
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
  if (platform === "win32" && process.platform === "win32") {
    // Windows does not apply POSIX mode 0700 to mkdir. Create each missing
    // product directory with a private DACL; refuse unsafe existing paths.
    const product = path.resolve(root, "ssh-mcp-pro");
    preparePrivateWindowsDirectory(product, "browser host");
    preparePrivateWindowsDirectory(path.join(product, "browser-host"), "browser host");
    return;
  }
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
