import { installedChromiumExtensionIds } from "./agent-browser-host-identity.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { assertPrivateSupervisorPaths } from "./agent-supervisor-permissions.js";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_PROTOCOL_VERSION,
} from "./browser-protocol.js";
import { decodeNativeMessages, encodeNativeMessage } from "./browser-native-framing.js";
import { normalizeBrowserOrigins } from "./browser-origins.js";
import {
  BrowserBridgeDispatcher,
  type BrowserDispatchOutcome,
} from "./agent-browser-bridge-dispatch.js";
import type { ActionRequestEnvelope, AgentPolicy } from "./types.js";

export const BROWSER_BRIDGE_METADATA = "browser-bridge.json";
const MAX_STATUS_UPDATES = 128;
const MAX_METADATA_BYTES = 4096;
const SESSION_IDLE_MS = 5 * 60_000;

interface BridgeMetadata {
  protocol: 1;
  endpoint: string;
  token: string;
}

// The private directory itself is not sufficient if another account can
// rename one of its ancestors. Root/current-user owned sticky directories
// (e.g. /tmp) protect the trusted child entry and remain supported.
function assertTrustedPosixAncestry(directory: string): void {
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Untrusted browser bridge directory ancestry");
  let parent = dirname(directory);
  for (;;) {
    const stat = lstatSync(parent);
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
    ) {
      throw new Error("Untrusted browser bridge directory ancestry");
    }
    const next = dirname(parent);
    if (next === parent) break;
    parent = next;
  }
}

function privateConfigDirectory(configFile: string): string {
  const absolute = resolve(configFile);
  const directory = dirname(absolute);
  assertPrivateSupervisorPaths(
    [
      { path: directory, kind: "directory" },
      { path: absolute, kind: "file" },
    ],
    directory,
  );
  const canonical = realpathSync.native(directory);
  assertTrustedPosixAncestry(canonical);
  return canonical;
}

function configuredStoreExtensionIds(extra?: readonly string[]): string[] {
  const candidates = [process.env.SSH_MCP_BROWSER_EXTENSION_ID ?? "", ...(extra ?? [])];
  return candidates.filter((id) => /^[a-p]{32}$/u.test(id));
}

function validCaller(caller: unknown, extraExtensionIds?: readonly string[]): caller is string {
  if (
    caller === BROWSER_FIREFOX_EXTENSION_ID ||
    caller === `chrome-extension://${BROWSER_CHROMIUM_DEV_EXTENSION_ID}/`
  ) {
    return true;
  }
  return configuredStoreExtensionIds(extraExtensionIds).some(
    (id) => caller === `chrome-extension://${id}/`,
  );
}

function validToken(value: unknown, expected: string): boolean {
  if (
    typeof value !== "string" ||
    value.length !== 64 ||
    [...value].some(
      (character) =>
        !((character >= "0" && character <= "9") || (character >= "a" && character <= "f")),
    )
  )
    return false;
  const left = Buffer.from(value, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function status(paused: boolean, available = false) {
  return { type: "bridge.status", protocol: BROWSER_PROTOCOL_VERSION, available, paused };
}

function handleAuthenticatedMessage(
  socket: Socket,
  message: Record<string, unknown>,
  dispatcher: BrowserBridgeDispatcher | undefined,
  updates: number,
): boolean {
  if (dispatcher) {
    if (message.type === "status" && typeof message.paused === "boolean") {
      dispatcher.handleClientMessage(socket, message);
      socket.write(encodeNativeMessage(status(message.paused, true)));
      return true;
    }
    return dispatcher.handleClientMessage(socket, message);
  }
  if (
    updates > MAX_STATUS_UPDATES ||
    Object.keys(message).length !== 2 ||
    message.type !== "status" ||
    typeof message.paused !== "boolean"
  ) {
    return false;
  }
  // Never interpret page requests or authorization booleans as local consent.
  socket.write(encodeNativeMessage(status(message.paused, false)));
  return true;
}

function handleBrowserSocket(
  socket: Socket,
  token: string,
  active: () => boolean,
  dispatcher?: BrowserBridgeDispatcher,
  extraExtensionIds?: readonly string[],
): void {
  socket.on("error", () => {});
  socket.setTimeout(5_000, () => socket.destroy());
  void (async () => {
    let authenticated = false;
    let updates = 0;
    for await (const message of decodeNativeMessages(socket)) {
      if (!active()) break;
      if (!authenticated) {
        if (
          Object.keys(message).length !== 3 ||
          message.type !== "host.hello" ||
          !validCaller(message.caller, extraExtensionIds) ||
          !validToken(message.token, token)
        ) {
          break;
        }
        authenticated = true;
        socket.setTimeout(SESSION_IDLE_MS);
        dispatcher?.registerSocket(socket, message.caller);
        socket.write(
          encodeNativeMessage({
            type: "bridge.ready",
            protocol: BROWSER_PROTOCOL_VERSION,
            available: dispatcher !== undefined,
          }),
        );
        continue;
      }
      if (!handleAuthenticatedMessage(socket, message, dispatcher, ++updates)) break;
    }
    socket.destroy();
  })().catch(() => socket.destroy());
}

/** A real per-agent, authenticated local transport for browser extensions. */
export interface BrowserLocalBridge {
  readonly endpoint: string;
  dispatch?(
    action: ActionRequestEnvelope,
    policy: AgentPolicy,
    timeoutMs: number,
  ): Promise<BrowserDispatchOutcome>;
  revoke?(reason: string): void;
  close(): Promise<void>;
}

export interface BrowserLocalBridgeOptions {
  enableDispatch?: boolean;
  allowedExtensionIds?: readonly string[];
}

/** An explicit local opt-in AND an applied, signed, site-scoped policy are required. */
export function browserBridgePermitted(
  policy: AgentPolicy,
  env = process.env.SSH_MCP_AGENT_BROWSER,
): boolean {
  if (
    env !== "on" ||
    policy.capabilities["browser.read"] !== true ||
    !Array.isArray(policy.allowBrowserOrigins) ||
    policy.allowBrowserOrigins.length === 0
  )
    return false;
  try {
    const accepted = normalizeBrowserOrigins(policy.allowBrowserOrigins);
    return (
      accepted.length === policy.allowBrowserOrigins.length &&
      accepted.every((site, index) => site === policy.allowBrowserOrigins?.at(index))
    );
  } catch {
    return false;
  }
}

function requireAvailableBridgeSlot(manifestPath: string): void {
  if (lstatSync(manifestPath, { throwIfNoEntry: false })) {
    throw new Error("Browser bridge is already registered");
  }
}

function cleanupFailedBridge(
  server: Server,
  sockets: Set<Socket>,
  endpoint: string,
  manifestPath: string,
  registered: boolean,
): Promise<void> {
  for (const socket of sockets) socket.destroy();
  return new Promise<void>((done) => {
    server.close(() => {
      done();
    });
  }).then(() => {
    if (registered) {
      try {
        unlinkSync(manifestPath);
      } catch {
        /* fail closed */
      }
    }
    if (process.platform !== "win32") {
      try {
        unlinkSync(endpoint);
      } catch {
        /* already removed */
      }
    }
  });
}

/** Only start after verifying the remote agent.ready proof. */
export async function startBrowserLocalBridge(
  configFile: string,
  options: BrowserLocalBridgeOptions = {},
): Promise<BrowserLocalBridge> {
  const directory = privateConfigDirectory(configFile);
  const token = randomBytes(32).toString("hex");
  const id = randomBytes(12).toString("hex");
  const endpoint =
    process.platform === "win32"
      ? String.raw`\\.\pipe\ssh-mcp-pro-browser-${id}`
      : join(directory, `.browser-${id}.sock`);
  const manifestPath = join(directory, BROWSER_BRIDGE_METADATA);
  // Never replace another running agent's bridge manifest.
  requireAvailableBridgeSlot(manifestPath);
  let active = true;
  const dispatcher = options.enableDispatch ? new BrowserBridgeDispatcher() : undefined;
  const allowedExtensionIds = [
    ...installedChromiumExtensionIds(),
    ...(options.allowedExtensionIds ?? []),
  ];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    if (sockets.size >= 4 || !active) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    handleBrowserSocket(socket, token, () => active, dispatcher, allowedExtensionIds);
  });
  // A server error after listen must revoke the bridge instead of crashing
  // the general-purpose device agent.
  server.on("error", () => {
    active = false;
    for (const socket of sockets) socket.destroy();
  });
  let registered = false;
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(endpoint, () => {
        server.off("error", fail);
        done();
      });
    });
    if (process.platform !== "win32") chmodSync(endpoint, 0o600);
    const metadata: BridgeMetadata = { protocol: 1, endpoint, token };
    const fd = openSync(
      manifestPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    registered = true;
    try {
      writeFileSync(fd, JSON.stringify(metadata), "utf8");
    } finally {
      closeSync(fd);
    }
    assertPrivateSupervisorPaths([{ path: manifestPath, kind: "file" }]);
  } catch {
    active = false;
    await cleanupFailedBridge(server, sockets, endpoint, manifestPath, registered);
    throw new Error("Could not create private browser bridge");
  }
  let closing: Promise<void> | undefined;
  return {
    endpoint,
    ...(dispatcher
      ? {
          dispatch: (action: ActionRequestEnvelope, policy: AgentPolicy, timeoutMs: number) =>
            dispatcher.dispatch(action, policy, timeoutMs),
          revoke: (reason: string) => {
            dispatcher.revokeAll(reason);
          },
        }
      : {}),
    close() {
      closing ??= (async () => {
        active = false;
        dispatcher?.revokeAll("Agent browser bridge closed");
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((done) =>
          server.close(() => {
            done();
          }),
        );
        // This path was created with O_EXCL in the private, owner-only
        // directory. Do not inspect and then unlink: that is a TOCTOU race.
        // Local processes with this account's OS identity are the trust boundary.
        try {
          unlinkSync(manifestPath);
        } catch {
          /* already absent; never follow a redirected path */
        }
        if (process.platform !== "win32") {
          try {
            unlinkSync(endpoint);
          } catch {
            /* already removed */
          }
        }
      })();
      return closing;
    },
  };
}

/**
 * The configured device account and OS administrators are trusted, not other
 * local users. Verify the opened descriptor as well as the private path.
 * A bounded read also rejects a file that grows after the stat check.
 */
function readPrivateMetadata(file: string): string {
  // Open once without following a final symlink; do not check a path and then
  // open it. Validate the opened object before reading any bytes.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    // Windows also requires the path-based owner/ACL check. Keep it after
    // opening and verify the path still identifies the opened file.
    assertPrivateSupervisorPaths([{ path: file, kind: "file" }]);
    const current = lstatSync(file);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      opened.size > MAX_METADATA_BYTES ||
      (process.platform !== "win32" &&
        (opened.uid !== process.getuid?.() || (opened.mode & 0o077) !== 0))
    ) {
      throw new Error("Invalid browser bridge metadata");
    }
    const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, length);
      if (bytes === 0) break;
      length += bytes;
    }
    if (length > MAX_METADATA_BYTES) throw new Error("Invalid browser bridge metadata");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Read only private agent-created metadata; never accept a model-supplied endpoint. */
export function readBrowserBridgeMetadata(configFile: string): BridgeMetadata {
  const directory = privateConfigDirectory(configFile);
  const file = join(directory, BROWSER_BRIDGE_METADATA);
  const raw: unknown = JSON.parse(readPrivateMetadata(file));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid browser bridge metadata");
  }
  const entry = raw as Record<string, unknown>;
  if (
    Object.keys(entry).length !== 3 ||
    entry.protocol !== 1 ||
    typeof entry.token !== "string" ||
    !/^[a-f0-9]{64}$/u.test(entry.token) ||
    typeof entry.endpoint !== "string"
  )
    throw new Error("Invalid browser bridge metadata");
  if (process.platform === "win32") {
    const prefix = String.raw`\\.\pipe\ssh-mcp-pro-browser-`;
    if (
      !entry.endpoint.startsWith(prefix) ||
      !/^[a-f0-9]{24}$/u.test(entry.endpoint.slice(prefix.length))
    )
      throw new Error("Invalid browser bridge endpoint");
  } else {
    const expectedPrefix = join(directory, ".browser-");
    if (
      !entry.endpoint.startsWith(expectedPrefix) ||
      !/^[a-f0-9]{24}[.]sock$/u.test(entry.endpoint.slice(expectedPrefix.length))
    )
      throw new Error("Invalid browser bridge endpoint");
  }
  return entry as unknown as BridgeMetadata;
}
