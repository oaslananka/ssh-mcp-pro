import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import {
  BROWSER_CHROMIUM_DEV_EXTENSION_ID,
  BROWSER_FIREFOX_EXTENSION_ID,
  BROWSER_NATIVE_HOST_NAME,
} from "./browser-protocol.js";
import { decodeNativeMessages, encodeNativeMessage } from "./browser-native-framing.js";
import { readBrowserBridgeMetadata } from "./agent-browser-local-bridge.js";

const DEFAULT_CONFIG = join(homedir(), ".sshautomator", "agent.json");
const MAX_NATIVE_STATUS_MESSAGES = 128;

export function validatedNativeCaller(args: readonly string[]): string | undefined {
  if (args.length < 1 || args.length > 2) return undefined;
  const origin = "chrome-extension://" + BROWSER_CHROMIUM_DEV_EXTENSION_ID;
  if (
    (args[0] === origin || args[0] === origin + "/") &&
    (args.length === 1 || /^--parent-window=[0-9]{1,20}$/u.test(args[1] ?? ""))
  )
    return origin + "/";
  // Firefox: native host manifest path first, add-on ID second.
  // Only the browser's manifest filename is accepted, not arbitrary paths.
  if (
    args.length === 2 &&
    args[1] === BROWSER_FIREFOX_EXTENSION_ID &&
    isAbsolute(args[0] ?? "") &&
    basename(args[0] ?? "") === BROWSER_NATIVE_HOST_NAME + ".json"
  )
    return BROWSER_FIREFOX_EXTENSION_ID;
  return undefined;
}

function validBridgeReady(value: Record<string, unknown>): boolean {
  return (
    Object.keys(value).length === 3 &&
    value.type === "bridge.ready" &&
    value.protocol === 1 &&
    value.available === false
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

/**
 * Invoked by the browser's registered native host executable, never by a
 * page script. It only proves the same-user agent bridge is available; page
 * content and remote browser operations remain unavailable.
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
  } finally {
    socket.destroy();
  }
}
