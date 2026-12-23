import { describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createZip } from "../../scripts/lib/browser-store.mjs";
import {
  bundleChecksumName,
  bundleNames,
  buildReleaseBundles,
  readZip,
  verifyBundle,
} from "../../scripts/lib/release-bundles.mjs";

const root = resolve(__dirname, "../..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  version: string;
};

describe("release bundles", () => {
  test("builds deterministic, verified archives with exact checksums", () => {
    const first = mkdtempSync(join(tmpdir(), "bundles-a-"));
    const second = mkdtempSync(join(tmpdir(), "bundles-b-"));
    try {
      const names = buildReleaseBundles({ root, outDir: first, version });
      buildReleaseBundles({ root, outDir: second, version });
      expect(names).toEqual(bundleNames(version));
      const sums = readFileSync(join(first, bundleChecksumName(version)), "utf8")
        .trim()
        .split("\n");
      expect(sums).toHaveLength(names.length);
      for (const [index, name] of names.entries()) {
        const bytes = readFileSync(join(first, name));
        expect(sums[index]).toBe(createHash("sha256").update(bytes).digest("hex") + "  " + name);
        expect(bytes.equals(readFileSync(join(second, name)))).toBe(true);
      }
      const chrome = readZip(readFileSync(join(first, names[0] as string)));
      const store = readZip(readFileSync(join(first, names[1] as string)));
      expect(JSON.parse(String(chrome.get("manifest.json"))).key).toBeTypeOf("string");
      expect(JSON.parse(String(store.get("manifest.json"))).key).toBeUndefined();
    } finally {
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  test("refuses archives that a store or portal would reject", () => {
    const file = (name: string, data: unknown) => ({
      name,
      data: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)),
    });
    const plugin = (extra: { name: string; data: Buffer }[], v = version) =>
      createZip([
        file("plugin.json", { name: "ssh-mcp-pro", version: v }),
        file("mcp.json", {}),
        file("assets/icon-512.png", "png"),
        ...extra,
      ]);
    expect(verifyBundle("chatgpt-plugin", plugin([]), version)).toBe(3);
    expect(() => verifyBundle("chatgpt-plugin", plugin([], "0.0.1"), version)).toThrow("version");
    expect(() =>
      verifyBundle("chatgpt-plugin", plugin([file("__MACOSX/x", "x")]), version),
    ).toThrow("unexpected files");
    const claude = (extra: { name: string; data: Buffer }[]) =>
      createZip([
        file(".claude-plugin/plugin.json", { name: "ssh-mcp-pro", version }),
        file(".mcp.json", {}),
        file("README.md", "readme"),
        file("skills/a/SKILL.md", "skill"),
        ...extra,
      ]);
    expect(verifyBundle("claude-plugin", claude([]), version)).toBe(4);
    expect(() => verifyBundle("claude-plugin", claude([file("bin/run", "x")]), version)).toThrow(
      "bin/",
    );
    expect(() =>
      verifyBundle("claude-plugin", claude([file(".claude-plugin/icon.png", "png")]), version),
    ).toThrow("text-only");
    expect(() => readZip(Buffer.from("not a zip"))).toThrow("Not a ZIP");
  });
});
