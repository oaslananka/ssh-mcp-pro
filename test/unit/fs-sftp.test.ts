import { describe, expect, test, vi } from "vitest";
import type { FileEntryWithStats, SFTPWrapper, Stats } from "ssh2";
import {
  getSftpOrThrow,
  sftpReadFile,
  sftpWriteFile,
  sftpStat,
  sftpReaddir,
  sftpMkdir,
  sftpRmdir,
  sftpUnlink,
  sftpRename,
  sftpChmod,
  sftpMkdirRecursive,
  sftpRmdirRecursive,
} from "../../src/fs-sftp.js";

const noSuchFile = Object.assign(new Error("No such file"), { code: 2 });

interface RecordedCall {
  method: string;
  args: unknown[];
}

type MkdirError = Error | null | { code?: number };

interface FakeSftpOptions {
  entries?: FileEntryWithStats[];
  entriesByPath?: Record<string, FileEntryWithStats[]>;
  statSucceedsFor?: string[];
  statError?: Error | null;
  statResult?: Stats;
  mkdirError?: MkdirError;
  readdirError?: Error | null;
  unlinkError?: Error | null;
  rmdirError?: Error | null;
  readFileError?: Error | null;
  writeFileError?: Error | null;
  renameError?: Error | null;
  chmodError?: Error | null;
}

function createFakeSftp(options: FakeSftpOptions = {}): {
  sftp: SFTPWrapper;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const {
    entries = [],
    entriesByPath = {},
    statSucceedsFor = [],
    statError = noSuchFile,
    statResult = { mode: 0o100644 } as unknown as Stats,
    mkdirError = null,
    readdirError = null,
    unlinkError = null,
    rmdirError = null,
    readFileError = null,
    writeFileError = null,
    renameError = null,
    chmodError = null,
  } = options;

  const record = (method: string, args: unknown[]) => {
    calls.push({ method, args });
  };

  const sftp = {
    readFile: vi.fn((_path: string, cb: (err: Error | null, data: Buffer) => void) => {
      record("readFile", [_path]);
      cb(readFileError, Buffer.from("data"));
    }),
    writeFile: vi.fn(
      (_path: string, _data: Buffer, _options: object, cb: (err: Error | null) => void) => {
        record("writeFile", [_path]);
        cb(writeFileError);
      },
    ),
    stat: vi.fn((_path: string, cb: (err: Error | null, stats: Stats) => void) => {
      record("stat", [_path]);
      if (statSucceedsFor.includes(_path)) {
        cb(null, statResult);
      } else {
        cb(statError, undefined as unknown as Stats);
      }
    }),
    readdir: vi.fn((_path: string, cb: (err: Error | null, list: FileEntryWithStats[]) => void) => {
      record("readdir", [_path]);
      cb(readdirError, entriesByPath[_path] ?? entries);
    }),
    mkdir: vi.fn((_path: string, cb: (err: MkdirError) => void) => {
      record("mkdir", [_path]);
      cb(mkdirError);
    }),
    rmdir: vi.fn((_path: string, cb: (err: Error | null) => void) => {
      record("rmdir", [_path]);
      cb(rmdirError);
    }),
    unlink: vi.fn((_path: string, cb: (err: Error | null) => void) => {
      record("unlink", [_path]);
      cb(unlinkError);
    }),
    rename: vi.fn((_old: string, _new: string, cb: (err: Error | null) => void) => {
      record("rename", [_old, _new]);
      cb(renameError);
    }),
    chmod: vi.fn((_path: string, _mode: number, cb: (err: Error | null) => void) => {
      record("chmod", [_path, _mode]);
      cb(chmodError);
    }),
  } as unknown as SFTPWrapper;

  return { sftp, calls };
}

function callNames(calls: RecordedCall[]) {
  return calls.map((c) => `${c.method}:${String(c.args[0])}`);
}

function fileEntry(filename: string, mode?: number): FileEntryWithStats {
  return {
    filename,
    longname: filename,
    attrs: { mode, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 } as unknown as Stats,
  } as unknown as FileEntryWithStats;
}

describe("getSftpOrThrow", () => {
  test("throws when the session has no SFTP subsystem", () => {
    expect(() => getSftpOrThrow({})).toThrow("SFTP subsystem is unavailable for this session");
    expect(() => getSftpOrThrow({ sftp: undefined })).toThrow(
      "SFTP subsystem is unavailable for this session",
    );
  });

  test("returns the SFTP wrapper when it is present", () => {
    const { sftp } = createFakeSftp();
    expect(getSftpOrThrow({ sftp })).toBe(sftp);
  });
});

describe("callback→Promise wrappers reject on callback error", () => {
  test.each([
    ["sftpReadFile", (sftp: SFTPWrapper) => sftpReadFile(sftp, "/x"), "readFileError"],
    [
      "sftpWriteFile",
      (sftp: SFTPWrapper) => sftpWriteFile(sftp, "/x", Buffer.from("d")),
      "writeFileError",
    ],
    ["sftpStat", (sftp: SFTPWrapper) => sftpStat(sftp, "/x"), "statError"],
    ["sftpReaddir", (sftp: SFTPWrapper) => sftpReaddir(sftp, "/x"), "readdirError"],
    ["sftpMkdir", (sftp: SFTPWrapper) => sftpMkdir(sftp, "/x"), "mkdirError"],
    ["sftpRmdir", (sftp: SFTPWrapper) => sftpRmdir(sftp, "/x"), "rmdirError"],
    ["sftpUnlink", (sftp: SFTPWrapper) => sftpUnlink(sftp, "/x"), "unlinkError"],
    ["sftpRename", (sftp: SFTPWrapper) => sftpRename(sftp, "/a", "/b"), "renameError"],
    ["sftpChmod", (sftp: SFTPWrapper) => sftpChmod(sftp, "/x", 0o644), "chmodError"],
  ] as const)("%s rejects with the callback error", async (_name, invoke, errorOption) => {
    const error = new Error("boom");
    const opts: Record<string, unknown> = {};
    opts[errorOption] = error;
    const { sftp } = createFakeSftp(opts as FakeSftpOptions);
    await expect(invoke(sftp)).rejects.toBe(error);
  });

  test.each([
    ["sftpReadFile", (sftp: SFTPWrapper) => sftpReadFile(sftp, "/x"), "readFile", {}],
    [
      "sftpWriteFile",
      (sftp: SFTPWrapper) => sftpWriteFile(sftp, "/x", Buffer.from("d")),
      "writeFile",
      {},
    ],
    ["sftpStat", (sftp: SFTPWrapper) => sftpStat(sftp, "/x"), "stat", { statError: null }],
    ["sftpReaddir", (sftp: SFTPWrapper) => sftpReaddir(sftp, "/x"), "readdir", {}],
    ["sftpMkdir", (sftp: SFTPWrapper) => sftpMkdir(sftp, "/x"), "mkdir", {}],
    ["sftpRmdir", (sftp: SFTPWrapper) => sftpRmdir(sftp, "/x"), "rmdir", {}],
    ["sftpUnlink", (sftp: SFTPWrapper) => sftpUnlink(sftp, "/x"), "unlink", {}],
    ["sftpRename", (sftp: SFTPWrapper) => sftpRename(sftp, "/a", "/b"), "rename", {}],
    ["sftpChmod", (sftp: SFTPWrapper) => sftpChmod(sftp, "/x", 0o644), "chmod", {}],
  ] as const)("%s resolves when the callback succeeds", async (_name, invoke, _method, opts) => {
    const { sftp, calls } = createFakeSftp(opts as FakeSftpOptions);
    await invoke(sftp);
    expect(calls.some((c) => c.method === _method)).toBe(true);
  });
});

describe("sftpMkdirRecursive", () => {
  test("creates absolute paths layer by layer, stat before mkdir per layer", async () => {
    const { sftp, calls } = createFakeSftp();
    await sftpMkdirRecursive(sftp, "/a/b/c");
    expect(callNames(calls)).toEqual([
      "stat:/a",
      "mkdir:/a",
      "stat:/a/b",
      "mkdir:/a/b",
      "stat:/a/b/c",
      "mkdir:/a/b/c",
    ]);
  });

  test("creates relative paths layer by layer", async () => {
    const { sftp, calls } = createFakeSftp();
    await sftpMkdirRecursive(sftp, "a/b/c");
    expect(callNames(calls)).toEqual([
      "stat:./a",
      "mkdir:./a",
      "stat:./a/b",
      "mkdir:./a/b",
      "stat:./a/b/c",
      "mkdir:./a/b/c",
    ]);
  });

  test("skips mkdir when stat succeeds for a layer", async () => {
    const { sftp, calls } = createFakeSftp({ statSucceedsFor: ["/a"] });
    await sftpMkdirRecursive(sftp, "/a/b/c");
    expect(callNames(calls)).toEqual([
      "stat:/a",
      "stat:/a/b",
      "mkdir:/a/b",
      "stat:/a/b/c",
      "mkdir:/a/b/c",
    ]);
  });

  test("swallows mkdir code 4 and continues with the next layer", async () => {
    const { sftp, calls } = createFakeSftp({ mkdirError: { code: 4 } });
    await expect(sftpMkdirRecursive(sftp, "/a/b/c")).resolves.toBeUndefined();
    expect(calls.filter((c) => c.method === "mkdir").map((c) => c.args[0])).toEqual([
      "/a",
      "/a/b",
      "/a/b/c",
    ]);
  });

  test("rethrows mkdir errors with a code other than 4", async () => {
    const { sftp } = createFakeSftp({ mkdirError: { code: 5 } });
    await expect(sftpMkdirRecursive(sftp, "/a/b")).rejects.toEqual({ code: 5 });
  });

  test("rethrows a non-code-4 Error from mkdir", async () => {
    const { sftp } = createFakeSftp({ mkdirError: new Error("permission denied") });
    await expect(sftpMkdirRecursive(sftp, "/a/b")).rejects.toThrow("permission denied");
  });
});

describe("sftpRmdirRecursive", () => {
  test("unlinks files, recurses into subdirectories, and removes contents before rmdir", async () => {
    const { sftp, calls } = createFakeSftp({
      entriesByPath: {
        "/d": [fileEntry("f1.txt", 0o100644), fileEntry("f2.txt"), fileEntry("sub", 0o040000)],
        "/d/sub": [fileEntry("inner.txt", 0o100644)],
      },
    });
    await sftpRmdirRecursive(sftp, "/d");
    expect(callNames(calls)).toEqual([
      "readdir:/d",
      "unlink:/d/f1.txt",
      "unlink:/d/f2.txt",
      "readdir:/d/sub",
      "unlink:/d/sub/inner.txt",
      "rmdir:/d/sub",
      "rmdir:/d",
    ]);
  });

  test("treats an entry without a mode field as a file and unlinks it", async () => {
    const { sftp, calls } = createFakeSftp({
      entries: [fileEntry("no-mode")],
    });
    await sftpRmdirRecursive(sftp, "/d");
    expect(callNames(calls)).toEqual(["readdir:/d", "unlink:/d/no-mode", "rmdir:/d"]);
    // It must not be recursed into or rmdir'd as a directory.
    expect(calls.some((c) => c.method === "readdir" && String(c.args[0]) === "/d/no-mode")).toBe(
      false,
    );
    expect(calls.some((c) => c.method === "rmdir" && String(c.args[0]) === "/d/no-mode")).toBe(
      false,
    );
  });

  test("removes an empty directory with just readdir and rmdir", async () => {
    const { sftp, calls } = createFakeSftp({ entries: [] });
    await sftpRmdirRecursive(sftp, "/d");
    expect(callNames(calls)).toEqual(["readdir:/d", "rmdir:/d"]);
  });

  test("propagates a readdir error", async () => {
    const error = new Error("readdir failed");
    const { sftp } = createFakeSftp({ readdirError: error });
    await expect(sftpRmdirRecursive(sftp, "/d")).rejects.toBe(error);
  });

  test("propagates an unlink error", async () => {
    const error = new Error("unlink failed");
    const { sftp } = createFakeSftp({
      entries: [fileEntry("f.txt", 0o100644)],
      unlinkError: error,
    });
    await expect(sftpRmdirRecursive(sftp, "/d")).rejects.toBe(error);
  });

  test("propagates an rmdir error after contents are removed", async () => {
    const error = new Error("rmdir failed");
    const { sftp, calls } = createFakeSftp({
      entries: [fileEntry("f.txt", 0o100644)],
      rmdirError: error,
    });
    await expect(sftpRmdirRecursive(sftp, "/d")).rejects.toBe(error);
    expect(callNames(calls)).toEqual(["readdir:/d", "unlink:/d/f.txt", "rmdir:/d"]);
  });
});
