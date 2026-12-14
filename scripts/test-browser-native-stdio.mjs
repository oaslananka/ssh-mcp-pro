// Test-only native-framing subprocess fixture. Never register as a browser
// native host. No browser APIs, pairing, credentials or real page data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeNativeMessages,
  encodeNativeMessage,
} from "../dist/remote/browser-native-framing.js";
import { BROWSER_MAX_RESULT_BYTES } from "../dist/remote/browser-protocol.js";

const self = fileURLToPath(import.meta.url);
const ping = { type: "fixture.ping", protocol: 1 };
const reply = { type: "fixture.status", protocol: 1, available: false };

function isFixturePing(value) {
  return (
    Object.keys(value).length === 2 &&
    Object.hasOwn(value, "type") &&
    Object.hasOwn(value, "protocol") &&
    value.type === ping.type &&
    value.protocol === ping.protocol
  );
}

async function fixtureChild() {
  try {
    for await (const message of decodeNativeMessages(process.stdin)) {
      if (!isFixturePing(message)) throw new Error("Unexpected fixture message");
      await new Promise((resolve, reject) => {
        process.stdout.write(encodeNativeMessage(reply), (error) =>
          error ? reject(error) : resolve(),
        );
      });
    }
  } catch {
    process.stderr.write("Fixture rejected input\n");
    process.exitCode = 1;
  }
}

function rawFrame(body, length = body.byteLength) {
  return Buffer.concat([new Uint8Array(new Uint32Array([length]).buffer), body]);
}

async function run(parts) {
  const child = spawn(process.execPath, [self, "--fixture-child"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdout = [];
  const stderr = [];
  let size = 0;
  let exceeded = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 5000);
  const append = (chunks, chunk) => {
    size += chunk.length;
    if (size > 8192) {
      exceeded = true;
      child.kill();
      return;
    }
    chunks.push(chunk);
  };
  child.stdout.on("data", (chunk) => append(stdout, chunk));
  child.stderr.on("data", (chunk) => append(stderr, chunk));
  // Rejected input may close the pipe before every write is delivered.
  child.stdin.on("error", () => {});
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  try {
    for (const part of parts) {
      if (child.stdin.destroyed) break;
      child.stdin.write(part);
      await delay(10);
    }
    child.stdin.end();
    const result = await exited;
    assert.equal(timedOut, false, "Fixture subprocess timeout");
    assert.equal(exceeded, false, "Fixture output limit exceeded");
    assert.equal(result.signal, null);
    const messages = [];
    for await (const message of decodeNativeMessages(stdout)) messages.push(message);
    return { code: result.code, messages, stderr: Buffer.concat(stderr).toString("utf8") };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function main() {
  const frame = encodeNativeMessage(ping);
  const accepted = (result, messages) =>
    assert.deepEqual(result, { code: 0, messages, stderr: "" });
  const rejected = (result) =>
    assert.deepEqual(result, { code: 1, messages: [], stderr: "Fixture rejected input\n" });
  const cases = [
    ["one frame", async () => accepted(await run([frame]), [reply])],
    [
      "split header and body",
      async () =>
        accepted(
          await run([
            frame.subarray(0, 1),
            frame.subarray(1, 4),
            frame.subarray(4, 9),
            frame.subarray(9),
          ]),
          [reply],
        ),
    ],
    [
      "coalesced frames",
      async () => accepted(await run([Buffer.concat([frame, frame])]), [reply, reply]),
    ],
    ["empty EOF", async () => accepted(await run([]), [])],
    ["truncated frame", async () => rejected(await run([frame.subarray(0, -1)]))],
    [
      "oversized header",
      async () => rejected(await run([rawFrame(Buffer.alloc(0), BROWSER_MAX_RESULT_BYTES + 1)])),
    ],
    [
      "malformed JSON",
      async () => rejected(await run([rawFrame(Buffer.from("{PRIVATE_FIXTURE"))])),
    ],
    [
      "unknown command",
      async () =>
        rejected(
          await run([encodeNativeMessage({ type: "request", protocol: 1, op: "page.read" })]),
        ),
    ],
    [
      "untrusted authority claim",
      async () => rejected(await run([encodeNativeMessage({ ...ping, approved: true })])),
    ],
    [
      "wrong protocol",
      async () => rejected(await run([encodeNativeMessage({ ...ping, protocol: 2 })])),
    ],
  ];
  for (const [name, test] of cases) {
    await test();
    console.log("PASS " + name);
  }
  console.log(
    JSON.stringify({
      platform: process.platform,
      node: process.version,
      passed: cases.length,
      failed: 0,
      fixtureOnly: true,
    }),
  );
}

if (process.argv.length === 3 && process.argv[2] === "--fixture-child") {
  await fixtureChild();
} else if (process.argv.length === 2) {
  await main();
} else {
  throw new Error("Invalid fixture arguments");
}
