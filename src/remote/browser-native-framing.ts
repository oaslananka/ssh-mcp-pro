import { BROWSER_MAX_RESULT_BYTES } from "./browser-protocol.js";

const HEADER_BYTES = Uint32Array.BYTES_PER_ELEMENT;

function isMessage(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireLength(size: number): void {
  if (size === 0 || size > BROWSER_MAX_RESULT_BYTES) {
    throw new Error("Invalid native message length");
  }
}

function parsePayload(bytes: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (isMessage(value)) return value;
  } catch {
    // Do not expose payload contents through errors.
  }
  throw new Error("Invalid native message payload");
}

/** Encode one JSON object using the browser's native-endian uint32 header. */
export function encodeNativeMessage(value: unknown): Buffer {
  if (!isMessage(value)) throw new Error("Invalid native message payload");
  let json: string;
  try {
    json = JSON.stringify(value);
    if (typeof json !== "string" || !json.startsWith("{")) {
      throw new Error("Not an object");
    }
  } catch {
    throw new Error("Invalid native message payload");
  }
  const size = Buffer.byteLength(json, "utf8");
  requireLength(size);
  const header = new Uint8Array(new Uint32Array([size]).buffer);
  return Buffer.concat([header, Buffer.from(json, "utf8")], HEADER_BYTES + size);
}

function requireCompleteFrame(headerUsed: number, body: Uint8Array | undefined): void {
  if (headerUsed !== 0 || body !== undefined) throw new Error("Incomplete native message");
}

/**
 * Decode a bounded stream of native messaging frames. Accept split or
 * coalesced frames, reject invalid lengths before allocating a body, and
 * never try to resynchronize after malformed input. The transport must
 * separately enforce authentication, deadlines and message schemas.
 */
export async function* decodeNativeMessages(
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const size = new Uint32Array(1);
  const header = new Uint8Array(size.buffer);
  let headerUsed = 0;
  let body: Uint8Array | undefined;
  let bodyUsed = 0;

  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      if (body === undefined) {
        const count = Math.min(HEADER_BYTES - headerUsed, chunk.length - offset);
        header.set(chunk.subarray(offset, offset + count), headerUsed);
        headerUsed += count;
        offset += count;
        if (headerUsed !== HEADER_BYTES) continue;
        const length = size.at(0) ?? 0;
        requireLength(length);
        body = new Uint8Array(length);
        bodyUsed = 0;
      }
      const count = Math.min(body.length - bodyUsed, chunk.length - offset);
      body.set(chunk.subarray(offset, offset + count), bodyUsed);
      bodyUsed += count;
      offset += count;
      if (bodyUsed === body.length) {
        const value = parsePayload(body);
        body = undefined;
        headerUsed = 0;
        bodyUsed = 0;
        yield value;
      }
    }
  }
  requireCompleteFrame(headerUsed, body);
}
