import { expect, test } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  chmodSync,
  linkSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  preserveLegacyPackage,
  verifyLegacyPackage,
  verifyLegacySource,
  readLegacyPrivateFile,
  retainReconstructedTree,
  inspectReconstructedTree,
  reconstructedNodeName,
} from "../../src/remote/agent-legacy-package-backup.js";

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-legacy-backup-"));
  const pkg = join(root, "ssh-mcp-pro");
  mkdirSync(join(pkg, "dist"), { recursive: true, mode: 0o700 });
  mkdirSync(join(pkg, "node_modules", "fixture"), { recursive: true, mode: 0o700 });
  writeFileSync(join(pkg, "package.json"), '{"name":"ssh-mcp-pro","version":"1.19.3"}', {
    mode: 0o600,
  });
  const entry = join(pkg, "dist", "agent-bin.js");
  writeFileSync(entry, "fixture entry", { mode: 0o600 });
  writeFileSync(join(pkg, "node_modules", "fixture", "index.js"), "fixture dependency", {
    mode: 0o600,
  });
  const node = join(root, "node");
  writeFileSync(node, "fixture executable", { mode: 0o700 });
  const destination = join(root, "backup");
  const binding = {
    deviceId: "agt_fixture",
    enrollmentFingerprint: "a".repeat(64),
    definitionSha256: "b".repeat(64),
  };
  return {
    root,
    pkg,
    entry,
    node,
    destination,
    binding,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
test("retains executable, complete package and dependencies; verifies without the source", () => {
  const f = fixture();
  try {
    const result = preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
    expect(result.version).toBe("1.19.3");
    expect(result.files).toBe(4);
    rmSync(f.pkg, { recursive: true });
    rmSync(f.node);
    expect(verifyLegacyPackage(f.destination, f.binding)).toEqual(result);
    expect(
      readFileSync(join(f.destination, "package", "node_modules", "fixture", "index.js"), "utf8"),
    ).toBe("fixture dependency");
    expect(readFileSync(join(f.destination, "node"), "utf8")).toBe("fixture executable");
  } finally {
    f.cleanup();
  }
});
test("rejects modified backup, extra files, and different enrollment", () => {
  const f = fixture();
  try {
    preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
    expect(() =>
      verifyLegacyPackage(f.destination, { ...f.binding, enrollmentFingerprint: "c".repeat(64) }),
    ).toThrow(/binding/i);
    const extra = join(f.destination, "package", "unexpected");
    writeFileSync(extra, "extra", { mode: 0o600 });
    expect(() => verifyLegacyPackage(f.destination, f.binding)).toThrow(/integrity/i);
    rmSync(extra);
    writeFileSync(join(f.destination, "package", "dist", "agent-bin.js"), "changed");
    expect(() => verifyLegacyPackage(f.destination, f.binding)).toThrow(/integrity/i);
  } finally {
    f.cleanup();
  }
});
test("never overwrites an existing backup or accepts a different package layout", () => {
  const f = fixture();
  try {
    expect(() =>
      preserveLegacyPackage(f.destination, f.node, join(f.pkg, "package.json"), f.binding),
    ).toThrow(/entry/i);
    expect(existsSync(f.destination)).toBe(false);
    preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
    expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
      /existing/i,
    );
  } finally {
    f.cleanup();
  }
});
test.skipIf(process.platform === "win32")(
  "preserves relative internal symlinks, rejects external ones",
  () => {
    const f = fixture();
    try {
      const link = join(f.pkg, "node_modules", "link");
      symlinkSync("fixture/index.js", link);
      preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
      expect(readFileSync(join(f.destination, "package", "node_modules", "link"), "utf8")).toBe(
        "fixture dependency",
      );
      rmSync(f.destination, { recursive: true });
      rmSync(link);
      symlinkSync(f.node, link);
      expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
        /link/i,
      );
    } finally {
      f.cleanup();
    }
  },
);

test("missing agent entry cannot produce a verified backup", () => {
  const f = fixture();
  try {
    rmSync(f.entry);
    expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow();
    expect(existsSync(f.destination)).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("rollback refuses an original package that no longer matches the backup", () => {
  const f = fixture();
  try {
    const result = preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
    verifyLegacySource(f.destination, f.node, f.entry, f.binding, result.sha256);
    writeFileSync(f.entry, "changed source");
    expect(() =>
      verifyLegacySource(f.destination, f.node, f.entry, f.binding, result.sha256),
    ).toThrow(/no longer matches/i);
  } finally {
    f.cleanup();
  }
});

test.skipIf(process.platform === "win32")(
  "backup refuses writable paths, hardlinked executables and non-runnable Node",
  () => {
    const f = fixture();
    try {
      chmodSync(f.pkg, 0o777);
      expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
        /owner controlled/i,
      );
      chmodSync(f.pkg, 0o700);
      chmodSync(f.node, 0o600);
      expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
        /runnable/i,
      );
      chmodSync(f.node, 0o700);
      const linked = join(f.root, "node-link");
      linkSync(f.node, linked);
      expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
        /executable/i,
      );
      rmSync(linked);
      expect(() =>
        preserveLegacyPackage(join(f.pkg, "backup"), f.node, f.entry, f.binding),
      ).toThrow(/location/i);
      expect(existsSync(f.destination)).toBe(false);
      chmodSync(f.root, 0o755);
      expect(() => preserveLegacyPackage(f.destination, f.node, f.entry, f.binding)).toThrow(
        /owner controlled/i,
      );
    } finally {
      f.cleanup();
    }
  },
);
test("backup refuses wrong manifests and wrong requested rollback digest", () => {
  const f = fixture();
  try {
    const result = preserveLegacyPackage(f.destination, f.node, f.entry, f.binding);
    expect(() =>
      verifyLegacySource(f.destination, f.node, f.entry, f.binding, "0".repeat(64)),
    ).toThrow(/digest differs/i);
    expect(() => verifyLegacyPackage(f.destination, { ...f.binding, deviceId: "other" })).toThrow(
      /binding/i,
    );
    expect(() =>
      verifyLegacyPackage(f.destination, { ...f.binding, definitionSha256: "0".repeat(64) }),
    ).toThrow(/binding/i);
    const extra = join(f.destination, "unexpected");
    writeFileSync(extra, "unexpected", { mode: 0o600 });
    expect(() => verifyLegacyPackage(f.destination, f.binding)).toThrow(/integrity/i);
    rmSync(extra);
    const manifest = join(f.destination, "manifest.json");
    for (const changed of [
      { files: result.files + 1 },
      { bytes: result.bytes + 1 },
      { version: "1.19.4" },
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...result, ...changed }));
      expect(() => verifyLegacyPackage(f.destination, f.binding)).toThrow(/integrity/i);
    }
  } finally {
    f.cleanup();
  }
});
test("reconstructed fallback preserves hoisted dependencies, rejects altered or existing trees, and verifies bounded private files", () => {
  const f = fixture();
  try {
    const project = join(f.root, "project");
    const dist = join(project, "node_modules", "ssh-mcp-pro", "dist");
    mkdirSync(dist, { recursive: true, mode: 0o700 });
    writeFileSync(join(dist, "agent-bin.js"), "runtime", { mode: 0o600 });
    const hoisted = join(project, "node_modules", "hoisted");
    mkdirSync(hoisted, { mode: 0o700 });
    writeFileSync(join(hoisted, "index.js"), "dependency", { mode: 0o600 });
    const artifact = join(project, "release.tgz");
    writeFileSync(artifact, "artifact", { mode: 0o600 });
    const retained = retainReconstructedTree(f.destination, f.node, project);
    expect(inspectReconstructedTree(f.destination)).toEqual(retained);
    expect(readFileSync(join(f.destination, reconstructedNodeName), "utf8")).toBe(
      "fixture executable",
    );
    expect(readLegacyPrivateFile(join(f.destination, "package", "release.tgz"), 8).toString()).toBe(
      "artifact",
    );
    expect(() => readLegacyPrivateFile(join(f.destination, "package", "release.tgz"), 7)).toThrow(
      /invalid legacy backup file/i,
    );
    expect(() => retainReconstructedTree(f.destination, f.node, project)).toThrow(
      /existing reconstructed/i,
    );
    expect(() => retainReconstructedTree(join(project, "inside"), f.node, project)).toThrow(
      /location/i,
    );
    writeFileSync(join(f.destination, "package", "node_modules", "hoisted", "index.js"), "changed");
    expect(inspectReconstructedTree(f.destination).sha256).not.toBe(retained.sha256);
  } finally {
    f.cleanup();
  }
});
