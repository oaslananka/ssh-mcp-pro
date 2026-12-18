import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { diagnoseUnavailableBridge } from "./agent-browser-diagnostics.js";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
  BROWSER_PROTOCOL_VERSION,
} from "./browser-protocol.js";
import { decodeNativeMessages, encodeNativeMessage } from "./browser-native-framing.js";
import { readBrowserBridgeMetadata } from "./agent-browser-local-bridge.js";
import { installedChromiumExtensionIds } from "./agent-browser-host-identity.js";
import { installedPackageVersion } from "./package-version.js";

const DEFAULT_CONFIG = join(homedir(), ".sshautomator", "agent.json");
const MAX_NATIVE_STATUS_MESSAGES = 128;

function allowedChromiumOrigins(): string[] {
  const origins = ["chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID];
  for (const storeId of [
    ...installedChromiumExtensionIds(),
    process.env.SSH_MCP_BROWSER_EXTENSION_ID ?? "",
  ]) {
    if (/^[a-p]{32}$/u.test(storeId) && storeId !== BROWSER_CHROMIUM_DEV_EXTENSION_ID)
      origins.push("chrome-extension://" + storeId);
  }
  return origins;
}

export function validatedNativeCaller(args: readonly string[]): string | undefined {
  if (args.length < 1 || args.length > 2) return undefined;
  for (const origin of allowedChromiumOrigins()) {
    if (
      (args[0] === origin || args[0] === origin + "/") &&
      (args.length === 1 || /^--parent-window=\d{1,20}$/u.test(args[1] ?? ""))
    ) {
      return origin + "/";
    }
  }
  // Firefox: native host manifest path first, add-on ID second.
  // Only the browser's manifest filename is accepted, not arbitrary paths.
  if (
    args.length === 2 &&
    args[1] === BROWSER_FIREFOX_EXTENSION_ID &&
    isAbsolute(args[0] ?? "") &&
    (basename(args[0] ?? "") === BROWSER_NATIVE_HOST_NAME + ".json" ||
      (process.platform === "win32" &&
        basename(args[0] ?? "") === BROWSER_NATIVE_HOST_NAME + ".gecko.json"))
  ) {
    return BROWSER_FIREFOX_EXTENSION_ID;
  }
  return undefined;
}

function validBridgeReady(value: Record<string, unknown>): boolean {
  return (
    Object.keys(value).length === 3 &&
    value.type === "bridge.ready" &&
    value.protocol === 1 &&
    typeof value.available === "boolean"
  );
}

function validBridgeStatus(value: Record<string, unknown>, paused: boolean): boolean {
  return (
    Object.keys(value).length === 4 &&
    value.type === "bridge.status" &&
    value.protocol === 1 &&
    value.available === false &&
    value.paused === paused
  );
}

function validLocalStatusMessage(value: Record<string, unknown>): value is {
  type: "status";
  paused: boolean;
} {
  return (
    Object.keys(value).length === 2 && value.type === "status" && typeof value.paused === "boolean"
  );
}

function validBidirectionalClientMessage(value: Record<string, unknown>): boolean {
  return value.type === "hello" || value.type === "status" || value.type === "response";
}

function validBidirectionalBridgeMessage(value: Record<string, unknown>): boolean {
  return (
    value.type === "request" || value.type === "bridge.status" || value.type === "bridge.revoke"
  );
}

async function runStatusOnlyLoop(
  socket: Socket,
  stream: AsyncGenerator<Record<string, unknown>>,
  input: AsyncIterable<Uint8Array>,
  output: (frame: Buffer) => void,
): Promise<void> {
  let updates = 0;
  for await (const message of decodeNativeMessages(input)) {
    if (++updates > MAX_NATIVE_STATUS_MESSAGES || !validLocalStatusMessage(message)) {
      throw new Error("Unsupported native browser message");
    }
    socket.write(encodeNativeMessage({ type: "status", paused: message.paused }));
    const response = await stream.next();
    if (response.done || !validBridgeStatus(response.value, message.paused)) {
      throw new Error("Browser bridge connection lost");
    }
    output(encodeNativeMessage(response.value));
  }
}

async function runBidirectionalRelay(
  socket: Socket,
  stream: AsyncGenerator<Record<string, unknown>>,
  input: AsyncIterable<Uint8Array>,
  output: (frame: Buffer) => void,
): Promise<void> {
  const fromBridge = (async () => {
    for (;;) {
      const next = await stream.next();
      if (next.done) break;
      if (!validBidirectionalBridgeMessage(next.value)) {
        throw new Error("Unsupported bridge message");
      }
      output(encodeNativeMessage(next.value));
    }
  })();

  const fromExtension = (async () => {
    for await (const message of decodeNativeMessages(input)) {
      if (!validBidirectionalClientMessage(message)) {
        throw new Error("Unsupported native browser message");
      }
      socket.write(encodeNativeMessage(message));
    }
    socket.end();
  })();

  await Promise.all([fromBridge, fromExtension]);
}

/**
 * Invoked by the browser's registered native host executable, never by a
 * page script. Connects to the authenticated same-user agent bridge and relays
 * bounded framed messages (status-only when available=false, full consent-gated
 * dispatch when available=true).
 */
export async function runBrowserNativeHost(
  callerArgs: string[],
  configFile = process.env.SSHAUTOMATOR_AGENT_CONFIG ?? DEFAULT_CONFIG,
  input: AsyncIterable<Uint8Array> = process.stdin,
  output: (frame: Buffer) => void = (frame) => {
    process.stdout.write(frame);
  },
): Promise<void> {
  const caller = validatedNativeCaller(callerArgs);
  if (!caller) throw new Error("Unrecognized native host caller");
  const { endpoint, token } = readBrowserBridgeMetadata(configFile);
  const socket = createConnection(endpoint);
  socket.on("error", () => {});
  socket.setTimeout(5_000, () => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      if (socket.readyState === "open") {
        resolve();
        return;
      }
      socket.once("connect", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Browser bridge unavailable")));
    });
    const stream = decodeNativeMessages(socket);
    socket.write(encodeNativeMessage({ type: "host.hello", token, caller }));
    const hello = await stream.next();
    if (hello.done || !validBridgeReady(hello.value)) {
      throw new Error("Browser bridge handshake rejected");
    }
    output(encodeNativeMessage(hello.value));
    socket.setTimeout(5 * 60_000, () => socket.destroy());

    if (hello.value.available === true) {
      await runBidirectionalRelay(socket, stream, input, output);
    } else {
      await runStatusOnlyLoop(socket, stream, input, output);
    }
  } finally {
    socket.destroy();
  }
}

/**
 * CLI wrapper around `runBrowserNativeHost` that emits a single bounded
 * `bridge.diagnostic` frame to a verified caller before returning `false` when
 * the local bridge is unavailable. Unrecognized callers receive zero bytes.
 */
export async function runBrowserNativeHostWithDiagnostics(
  callerArgs: string[],
  configFile = process.env.SSHAUTOMATOR_AGENT_CONFIG ?? DEFAULT_CONFIG,
  input: AsyncIterable<Uint8Array> = process.stdin,
  output: (frame: Buffer) => void | Promise<void> = (frame) =>
    new Promise<void>((resolve) => {
      process.stdout.write(frame, () => resolve());
    }),
  hostBaseDir?: string,
): Promise<boolean> {
  try {
    await runBrowserNativeHost(callerArgs, configFile, input, (frame) => {
      void output(frame);
    });
    return true;
  } catch {
    if (validatedNativeCaller(callerArgs)) {
      const reason = diagnoseUnavailableBridge(configFile, {
        packageVersion: installedPackageVersion(),
        hostBaseDir,
      });
      await output(
        encodeNativeMessage({
          type: "bridge.diagnostic",
          protocol: BROWSER_PROTOCOL_VERSION,
          available: false,
          reason,
        }),
      );
    }
    return false;
  }
}
