import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  appendBoundedOutput,
  finalizeBoundedOutput,
  readFileBounded,
  readFilePageBounded,
  readFileTailBounded,
  type OutputAccumulator,
} from "../../src/remote/agent-bounded-io.js";

function accumulator(): OutputAccumulator {
  return { bytes: 0, chunks: [], truncated: false };
}

function markerFor(maxBytes: number): Buffer {
  return Buffer.from(`\n[truncated after ${maxBytes} bytes]\n`);
}

function fakeFile(
  content: Buffer,
  maxBytesPerRead = Number.MAX_SAFE_INTEGER,
): { handle: FileHandle; readCalls: number } {
  const state = { readCalls: 0 };
  const handle = {
    stat: async () => ({ size: content.byteLength }),
    read: async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number; buffer: Buffer }> => {
      state.readCalls += 1;
      const available = Math.max(
        0,
        Math.min(length, maxBytesPerRead, content.byteLength - position),
      );
      content.copy(buffer, offset, position, position + available);
      return { bytesRead: available, buffer };
    },
  } as unknown as FileHandle;
  return {
    handle,
    get readCalls() {
      return state.readCalls;
    },
  };
}

const tempDirs: string[] = [];

function tempFile(content: Buffer): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-bounded-io-"));
  tempDirs.push(dir);
  const file = path.join(dir, "data.bin");
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("appendBoundedOutput and finalizeBoundedOutput", () => {
  test("empty chunks after the accumulator is full do not mark output truncated", () => {
    const acc = accumulator();
    appendBoundedOutput(acc, Buffer.from("ab"), 4);
    appendBoundedOutput(acc, Buffer.alloc(0), 4);
    appendBoundedOutput(acc, Buffer.from("cd"), 4);
    expect(acc.bytes).toBe(4);
    expect(acc.truncated).toBe(false);

    appendBoundedOutput(acc, Buffer.alloc(0), 4);
    appendBoundedOutput(acc, Buffer.alloc(0), 4);
    expect(acc.bytes).toBe(4);
    expect(acc.truncated).toBe(false);
    expect(finalizeBoundedOutput(acc, 4)).toEqual({
      value: Buffer.from("abcd"),
      truncated: false,
    });
  });

  test("non-empty overflow after a full accumulator still marks truncation", () => {
    const acc = accumulator();
    appendBoundedOutput(acc, Buffer.from("abcd"), 4);
    appendBoundedOutput(acc, Buffer.alloc(0), 4);
    expect(acc.truncated).toBe(false);

    appendBoundedOutput(acc, Buffer.from("e"), 4);
    expect(acc.truncated).toBe(true);
    const result = finalizeBoundedOutput(acc, 4);
    expect(result.truncated).toBe(true);
    expect(result.value.byteLength).toBeLessThanOrEqual(4);
  });

  test("maxBytes <= 0 ignores empty chunks and marks truncation for non-empty chunks", () => {
    const acc = accumulator();
    appendBoundedOutput(acc, Buffer.alloc(0), 0);
    expect(acc.truncated).toBe(false);
    expect(finalizeBoundedOutput(acc, 0)).toEqual({
      value: Buffer.alloc(0),
      truncated: false,
    });

    appendBoundedOutput(acc, Buffer.from("a"), 0);
    expect(acc.truncated).toBe(true);
    expect(finalizeBoundedOutput(acc, 0)).toEqual({
      value: Buffer.alloc(0),
      truncated: true,
    });
  });

  test("finalize appends a marker only when bytes were actually dropped", () => {
    const acc = accumulator();
    appendBoundedOutput(acc, Buffer.from("ab"), 64);
    appendBoundedOutput(acc, Buffer.alloc(0), 64);
    expect(finalizeBoundedOutput(acc, 64)).toEqual({
      value: Buffer.from("ab"),
      truncated: false,
    });

    appendBoundedOutput(acc, Buffer.from("c".repeat(70)), 64);
    const result = finalizeBoundedOutput(acc, 64);
    expect(result.truncated).toBe(true);
    expect(result.value.byteLength).toBeLessThanOrEqual(64);
    const payloadBytes = 64 - markerFor(64).byteLength;
    expect(result.value.toString("utf8")).toBe(
      `${"ab"}${"c".repeat(payloadBytes - 2)}${markerFor(64).toString("utf8")}`,
    );
  });
});

describe("truncation marker length limits", () => {
  const limits = [0, 1, 2, 3, 4, 10, 27, 28, 29, 32, 64, 256];

  for (const maxBytes of limits) {
    test(`never exceeds maxBytes=${maxBytes} for accumulator and file reads`, async () => {
      const input = Buffer.from("x".repeat(maxBytes + 64));
      const acc = accumulator();
      appendBoundedOutput(acc, input, maxBytes);
      const finalized = finalizeBoundedOutput(acc, maxBytes);
      expect(finalized.truncated).toBe(true);
      expect(finalized.value.byteLength).toBeLessThanOrEqual(maxBytes);
      if (maxBytes >= markerFor(maxBytes).byteLength) {
        expect(finalized.value.subarray(-markerFor(maxBytes).byteLength)).toEqual(
          markerFor(maxBytes),
        );
      } else {
        expect(finalized.value).toEqual(markerFor(maxBytes).subarray(0, maxBytes));
      }

      const file = fakeFile(input);
      const bounded = await readFileBounded(file.handle, maxBytes);
      expect(bounded.truncated).toBe(true);
      expect(bounded.value.byteLength).toBeLessThanOrEqual(maxBytes);

      const tail = await readFileTailBounded(file.handle, maxBytes, 1);
      expect(tail.truncated).toBe(true);
      expect(tail.value.byteLength).toBeLessThanOrEqual(maxBytes);
    });
  }
});

describe("readFileBounded", () => {
  test("returns entire file without a marker when within limit", async () => {
    const content = Buffer.from("hello world");
    const fake = fakeFile(content, 3);
    const result = await readFileBounded(fake.handle, 64);
    expect(result).toEqual({ value: content, truncated: false });
    expect(fake.readCalls).toBeGreaterThan(1);
  });

  test("keeps payload plus marker when the marker fits the limit", async () => {
    const content = Buffer.from("a".repeat(200));
    const { handle } = fakeFile(content);
    const result = await readFileBounded(handle, 64);
    expect(result.truncated).toBe(true);
    expect(result.value.byteLength).toBeLessThanOrEqual(64);
    const payloadBytes = 64 - markerFor(64).byteLength;
    expect(result.value.toString("utf8")).toBe(
      `${"a".repeat(payloadBytes)}${markerFor(64).toString("utf8")}`,
    );
  });

  test("reads from a real temporary file", async () => {
    const content = Buffer.from("line one\nline two\n");
    const handle = await open(tempFile(content), "r");
    try {
      expect(await readFileBounded(handle, 64)).toEqual({ value: content, truncated: false });
      const truncated = await readFileBounded(handle, 10);
      expect(truncated.truncated).toBe(true);
      expect(truncated.value.byteLength).toBeLessThanOrEqual(10);
    } finally {
      await handle.close();
    }
  });
});

describe("readFilePageBounded", () => {
  test("advances nextOffsetBytes at UTF-8 code-point boundaries", async () => {
    const content = Buffer.from("a€€bc", "utf8"); // 1 + 3 + 3 + 2 = 9 bytes
    expect(content.byteLength).toBe(9);
    const { handle } = fakeFile(content);

    const first = await readFilePageBounded(handle, 0, 2);
    expect(first.value.toString("utf8")).toBe("a");
    expect(first.truncated).toBe(true);
    expect(first.nextOffsetBytes).toBe(1);
    expect(first.value.toString("utf8")).not.toContain("[truncated");

    const pages: Buffer[] = [first.value];
    let offset = first.nextOffsetBytes!;
    let reachedEnd = false;
    for (let step = 0; step < 10; step += 1) {
      const page = await readFilePageBounded(handle, offset, 3);
      expect(page.value.toString("utf8")).not.toContain("[truncated");
      pages.push(page.value);
      if (!page.truncated) {
        expect(offset + page.value.byteLength).toBe(content.byteLength);
        reachedEnd = true;
        break;
      }
      expect(page.nextOffsetBytes).toBe(offset + page.value.byteLength);
      offset = page.nextOffsetBytes!;
    }
    expect(reachedEnd).toBe(true);
    expect(pages.map((page) => page.toString("utf8"))).toEqual(["a", "€", "€", "bc"]);
    expect(Buffer.concat(pages)).toEqual(content);
  });

  test("computes nextOffsetBytes for a boundary-split multi-byte character", async () => {
    const content = Buffer.from("\u{1F600}\u{1F600}tail", "utf8");
    const { handle } = fakeFile(content);

    const first = await readFilePageBounded(handle, 0, 5);
    expect(first.value.toString("utf8")).toBe("\u{1F600}");
    expect(first.truncated).toBe(true);
    expect(first.nextOffsetBytes).toBe(4);

    const second = await readFilePageBounded(handle, first.nextOffsetBytes!, 5);
    expect(second.value.toString("utf8")).toBe("\u{1F600}t");
    expect(second.truncated).toBe(true);
    expect(second.nextOffsetBytes).toBe(9);

    const last = await readFilePageBounded(handle, second.nextOffsetBytes!, 5);
    expect(last).toEqual({ value: Buffer.from("ail"), truncated: false });
    expect(Buffer.concat([first.value, second.value, last.value]).equals(content)).toBe(true);
  });

  test("rejects offsets where no valid UTF-8 prefix can advance", async () => {
    const validPrefixTooSmall = fakeFile(Buffer.from("€", "utf8"));
    await expect(readFilePageBounded(validPrefixTooSmall.handle, 0, 2)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });

    const invalidUtf8 = fakeFile(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    await expect(readFilePageBounded(invalidUtf8.handle, 0, 4)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  });
});

describe("readFileTailBounded", () => {
  test("returns the last lines of a multi-line file", async () => {
    const content = Buffer.from("line1\nline2\nline3\nline4\nline5\n", "utf8");
    const file = tempFile(content);
    const handle = await open(file, "r");
    try {
      expect(await readFileTailBounded(handle, 100, 3)).toEqual({
        value: Buffer.from("line3\nline4\nline5\n"),
        truncated: false,
      });
      const limited = await readFileTailBounded(handle, 10, 3);
      expect(limited.truncated).toBe(true);
      expect(limited.value.byteLength).toBeLessThanOrEqual(10);
    } finally {
      await handle.close();
    }
  });

  test("returns an empty value when maxLines is zero", async () => {
    const { handle } = fakeFile(Buffer.from("line1\nline2\n"));
    expect(await readFileTailBounded(handle, 64, 0)).toEqual({
      value: Buffer.alloc(0),
      truncated: false,
    });
  });

  test("returns a truncation marker when the tail scan is truncated", async () => {
    const content = Buffer.alloc(70_000, 0x78); // single line larger than the tail scan window
    const { handle } = fakeFile(content);
    const result = await readFileTailBounded(handle, 64, 100);
    expect(result.truncated).toBe(true);
    expect(result.value.byteLength).toBeLessThanOrEqual(64);
    expect(result.value.toString("utf8")).toContain(markerFor(64).toString("utf8"));
  });

  test("appends a marker when the scan is truncated but the byte limit is not, without padding", async () => {
    const size = 10 * 1024 * 1024;
    const maxBytes = 9 * 1024 * 1024;
    const content = Buffer.alloc(size, 0x61);
    const { handle } = fakeFile(content);
    const result = await readFileTailBounded(handle, maxBytes, 10);
    expect(result.truncated).toBe(true);
    expect(result.value.byteLength).toBeLessThanOrEqual(maxBytes);
    // The scan window is capped at 8 MiB, so the value is that segment plus
    // the marker only; it must not be padded up to maxBytes. Assert length,
    // payload bytes and marker suffix directly instead of deep-comparing
    // multi-megabyte buffers.
    const segmentBytes = 8 * 1024 * 1024;
    const marker = markerFor(maxBytes);
    expect(result.value.byteLength).toBe(segmentBytes + marker.byteLength);
    expect(result.value.subarray(0, segmentBytes).every((byte) => byte === 0x61)).toBe(true);
    expect(result.value.subarray(-marker.byteLength)).toEqual(marker);
  });
});
