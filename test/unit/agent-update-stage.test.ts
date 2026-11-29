import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { retainVerifiedRuntime, readStagedRuntime } from "../../src/remote/agent-update-stage.js";

const bytes = Buffer.from("fixture runtime, never executed");
const candidate = {
  offeredVersion: "1.20.0",
  sourceSha: "a".repeat(40),
  sha256: createHash("sha256").update(bytes).digest("hex"),
  size: bytes.length,
};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ssh-stage-"));
  const config = join(root, "agent.json");
  writeFileSync(config, "identity fixture");
  return { root, config, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("versioned runtime staging", () => {
  test("publishes verified bytes only after provenance verification and retains the enrolled identity", async () => {
    const f = fixture();
    try {
      const verify = vi.fn(async (file: string) => {
        expect(readFileSync(file)).toEqual(bytes);
        if (file.includes(".pending-"))
          expect(existsSync(join(f.root, "updates", candidate.offeredVersion))).toBe(false);
      });
      const staged = await retainVerifiedRuntime(f.config, candidate, bytes, verify);
      expect(staged).toMatchObject({
        version: candidate.offeredVersion,
        sha256: candidate.sha256,
        activation: "not_performed",
      });
      expect(readFileSync(staged.runtimePath)).toEqual(bytes);
      expect(readFileSync(f.config, "utf8")).toBe("identity fixture");
      expect(verify).toHaveBeenCalledTimes(1);
      expect(await readStagedRuntime(f.config, candidate.offeredVersion, verify)).toEqual(staged);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      f.cleanup();
    }
  });
  test("fails closed and removes incomplete staging when provenance fails", async () => {
    const f = fixture();
    try {
      const verify = vi.fn(async () => {
        throw new Error("invalid provenance");
      });
      await expect(retainVerifiedRuntime(f.config, candidate, bytes, verify)).rejects.toThrow(
        "invalid provenance",
      );
      expect(existsSync(join(f.root, "updates", candidate.offeredVersion))).toBe(false);
      expect(readFileSync(f.config, "utf8")).toBe("identity fixture");
    } finally {
      f.cleanup();
    }
  });
  test("does not overwrite an already staged version with a different digest", async () => {
    const f = fixture();
    try {
      const verify = vi.fn(async () => {});
      const staged = await retainVerifiedRuntime(f.config, candidate, bytes, verify);
      const changed = Buffer.from("another runtime");
      const conflicting = {
        ...candidate,
        sha256: createHash("sha256").update(changed).digest("hex"),
        size: changed.length,
      };
      await expect(retainVerifiedRuntime(f.config, conflicting, changed, verify)).rejects.toThrow(
        /conflict/i,
      );
      expect(readFileSync(staged.runtimePath)).toEqual(bytes);
    } finally {
      f.cleanup();
    }
  });
  test("rejects modified bytes even if the manifest still claims verification", async () => {
    const f = fixture();
    try {
      const verify = vi.fn(async () => {});
      const staged = await retainVerifiedRuntime(f.config, candidate, bytes, verify);
      writeFileSync(staged.runtimePath, Buffer.alloc(bytes.length, 65));
      await expect(readStagedRuntime(f.config, candidate.offeredVersion, verify)).rejects.toThrow(
        /integrity/i,
      );
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      f.cleanup();
    }
  });
  test("rejects invalid version paths before creating files", async () => {
    const f = fixture();
    try {
      const verify = vi.fn(async () => {});
      await expect(
        retainVerifiedRuntime(
          f.config,
          { ...candidate, offeredVersion: "../escape" },
          bytes,
          verify,
        ),
      ).rejects.toThrow(/version/i);
      expect(existsSync(join(f.root, "updates"))).toBe(false);
    } finally {
      f.cleanup();
    }
  });
  test("rejects a symlink or junction for the update directory", async () => {
    const f = fixture();
    try {
      const target = join(f.root, "other");
      mkdirSync(target);
      symlinkSync(target, join(f.root, "updates"), "junction");
      await expect(
        retainVerifiedRuntime(f.config, candidate, bytes, async () => {}),
      ).rejects.toThrow(/directory/i);
      expect(existsSync(join(target, candidate.offeredVersion))).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});

test("does not replace an incomplete version directory", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "updates"), { mode: 0o700 });
    const partial = join(f.root, "updates", candidate.offeredVersion);
    mkdirSync(partial, { mode: 0o700 });
    writeFileSync(join(partial, "agent.mjs"), "partial");
    const verify = vi.fn(async () => {});
    await expect(retainVerifiedRuntime(f.config, candidate, bytes, verify)).rejects.toThrow(
      /incomplete/i,
    );
    expect(readFileSync(join(partial, "agent.mjs"), "utf8")).toBe("partial");
    expect(verify).not.toHaveBeenCalled();
  } finally {
    f.cleanup();
  }
});

test("does not publish bytes changed during verification", async () => {
  const f = fixture();
  try {
    const verify = vi.fn(async (file: string) => {
      writeFileSync(file, Buffer.alloc(bytes.length, 65));
    });
    await expect(retainVerifiedRuntime(f.config, candidate, bytes, verify)).rejects.toThrow(
      /integrity/i,
    );
    expect(existsSync(join(f.root, "updates", candidate.offeredVersion))).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("rejects concurrent conflicting stages without replacing the successful stage", async () => {
  const f = fixture();
  try {
    const changed = Buffer.from("different concurrent runtime");
    const conflicting = {
      ...candidate,
      size: changed.length,
      sha256: createHash("sha256").update(changed).digest("hex"),
    };
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const verify = async () => {
      if (++arrivals === 2) release();
      await barrier;
    };
    const results = await Promise.allSettled([
      retainVerifiedRuntime(f.config, candidate, bytes, verify),
      retainVerifiedRuntime(f.config, conflicting, changed, verify),
    ]);
    const successful = results.filter((result) => result.status === "fulfilled");
    expect(successful).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const staged = await readStagedRuntime(f.config, candidate.offeredVersion, async () => {});
    expect(staged).toEqual(successful[0]!.value);
  } finally {
    f.cleanup();
  }
});

test("rejects a redirected runtime file before invoking provenance verification", async () => {
  const f = fixture();
  try {
    const verify = vi.fn(async () => {});
    const staged = await retainVerifiedRuntime(f.config, candidate, bytes, verify);
    const target = join(f.root, "elsewhere.mjs");
    writeFileSync(target, bytes, { mode: 0o600 });
    rmSync(staged.runtimePath);
    if (process.platform === "win32") {
      mkdirSync(target + ".dir");
      symlinkSync(target + ".dir", staged.runtimePath, "junction");
    } else {
      symlinkSync(target, staged.runtimePath);
    }
    await expect(readStagedRuntime(f.config, candidate.offeredVersion, verify)).rejects.toThrow();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(readFileSync(target)).toEqual(bytes);
  } finally {
    f.cleanup();
  }
});
