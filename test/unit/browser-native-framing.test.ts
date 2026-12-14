import { describe, expect, test } from "vitest";
import {
  decodeNativeMessages,
  encodeNativeMessage,
} from "../../src/remote/browser-native-framing.js";
import { BROWSER_MAX_RESULT_BYTES } from "../../src/remote/browser-protocol.js";

async function* chunks(...parts: Uint8Array[]) {
  yield* parts;
}

async function collect(parts: Uint8Array[]) {
  const values: unknown[] = [];
  for await (const value of decodeNativeMessages(chunks(...parts))) values.push(value);
  return values;
}

function rawFrame(payload: Uint8Array, size = payload.byteLength) {
  const header = new Uint8Array(new Uint32Array([size]).buffer);
  return Buffer.concat([header, payload]);
}

describe("native messaging framing", () => {
  test("uses native-endian length and UTF-8 byte count", async () => {
    const data = { message: "Türkçe — 日本語" };
    const encoded = encodeNativeMessage(data);
    expect(new Uint32Array(Uint8Array.from(encoded.subarray(0, 4)).buffer)[0]).toBe(
      encoded.length - 4,
    );
    expect(await collect([encoded])).toEqual([data]);
  });

  test("accepts split headers, split UTF-8 bodies and multiple frames in a chunk", async () => {
    const a = encodeNativeMessage({ id: 1, text: "ç" });
    const b = encodeNativeMessage({ id: 2 });
    expect(
      await collect([
        a.subarray(0, 1),
        a.subarray(1, 3),
        a.subarray(3, 8),
        Buffer.concat([a.subarray(8), b]),
      ]),
    ).toEqual([{ id: 1, text: "ç" }, { id: 2 }]);
    expect(await collect([...a].map((byte) => Uint8Array.of(byte)))).toEqual([
      { id: 1, text: "ç" },
    ]);
  });

  test("fails immediately for zero or oversized lengths, without requiring a body", async () => {
    for (const size of [0, BROWSER_MAX_RESULT_BYTES + 1, 0xffff_ffff]) {
      await expect(collect([rawFrame(new Uint8Array(), size)])).rejects.toThrow(
        "Invalid native message length",
      );
    }
  });

  test("rejects invalid UTF-8, invalid JSON and non-object values", async () => {
    for (const payload of [
      Uint8Array.of(0xff),
      Buffer.from("{"),
      Buffer.from("null"),
      Buffer.from("[]"),
      Buffer.from("123"),
      Buffer.from('"text"'),
    ]) {
      await expect(collect([rawFrame(payload)])).rejects.toThrow("Invalid native message payload");
    }
  });

  test("rejects incomplete headers and bodies at EOF", async () => {
    const frame = encodeNativeMessage({ id: 1 });
    await expect(collect([frame.subarray(0, 3)])).rejects.toThrow("Incomplete native message");
    await expect(collect([frame.subarray(0, frame.length - 1)])).rejects.toThrow(
      "Incomplete native message",
    );
    expect(await collect([])).toEqual([]);
  });

  test("bounds outgoing payloads and refuses non-object messages", () => {
    expect(() => encodeNativeMessage({ text: "x".repeat(BROWSER_MAX_RESULT_BYTES) })).toThrow(
      "Invalid native message length",
    );
    for (const value of [null, [], 123, "text", undefined]) {
      expect(() => encodeNativeMessage(value)).toThrow("Invalid native message payload");
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encodeNativeMessage(cyclic)).toThrow("Invalid native message payload");
  });

  test("does not expose message contents in parse errors", async () => {
    await expect(collect([rawFrame(Buffer.from("{PRIVATE_FIXTURE"))])).rejects.toThrow(
      /^Invalid native message payload$/u,
    );
  });
});
