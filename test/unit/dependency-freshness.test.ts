import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";

const moduleUrl = new URL("../../scripts/check-dependency-freshness.mjs", import.meta.url).href;
const freshness = await import(moduleUrl);

describe("dependency freshness helpers", () => {
  test("reads independent Node version files and preserves report order", async () => {
    const files = [".node-version", ".nvmrc"];
    const source = await Promise.all(files.map((file) => readFile(file, "utf8")));
    const entries = await freshness.localToolchainEntries([], {}, "2026-11-02");
    expect(entries.map((entry: { component: string }) => entry.component)).toEqual(files);
    expect(entries.map((entry: { current: string }) => entry.current)).toEqual(
      source.map((value) => value.trim()),
    );
  });

  test("parses pinned package manager and Node engine floors", () => {
    expect(freshness.parsePackageManager("pnpm@11.0.9")).toEqual({
      name: "pnpm",
      version: "11.0.9",
    });

    expect(freshness.parseNodeEngineFloors("^22.22.2 || ^24.15.0")).toEqual([
      { major: 22, version: "22.22.2" },
      { major: 24, version: "24.15.0" },
    ]);
  });

  test("extracts versions from mixed engine constraints with malformed alternatives", () => {
    expect(freshness.parseNodeEngineFloors("20..21 || ^22.0.1 || 24.1.2.3")).toEqual([
      { major: 22, version: "22.0.1" },
      { major: 24, version: "24.1.2" },
    ]);
  });

  test("rejects malformed package manager versions and preserves valid semver prefixes", () => {
    expect(() => freshness.parsePackageManager("pnpm")).toThrow("Unsupported packageManager");
    expect(() => freshness.parsePackageManager("pnpm@1.2")).toThrow("Unsupported packageManager");
    expect(freshness.parsePackageManager("pnpm@11.0.9+sha512.hash")).toEqual({
      name: "pnpm",
      version: "11.0.9",
    });
  });

  test("extracts root importer versions from pnpm lockfile text", () => {
    const lockText = [
      'lockfileVersion: "9.0"',
      "",
      "importers:",
      "  .:",
      "    dependencies:",
      "      '@scope/package':",
      "        specifier: ^1.2.3",
      "        version: 1.2.4(peer@1.0.0)",
      '      "double-quoted":',
      "        specifier: 2.1.0",
      "        version: 2.1.0",
      "      zod:",
      "        specifier: ^4.4.3",
      "        version: 4.4.3",
      "    devDependencies:",
      "      typescript:",
      "        specifier: ^5.9.3",
      "        version: 5.9.3",
      "",
      "packages:",
    ].join("\n");

    expect(Object.fromEntries(freshness.parseRootImporterVersions(lockText))).toEqual({
      "@scope/package": "1.2.4",
      "double-quoted": "2.1.0",
      typescript: "5.9.3",
      zod: "4.4.3",
    });
  });

  test("requires exact lockfile indentation for root importer groups and versions", () => {
    const text = [
      "importers:",
      "  .:",
      "    dependencies:",
      "      valid:",
      "        version: 1.2.3",
      "       version: 9.9.9",
      "     invalid:",
      "       version: 8.8.8",
      "    devDependencies:",
      "      other:",
      "        version: 3.4.5",
      "packages:",
    ].join("\n");
    expect(Object.fromEntries(freshness.parseRootImporterVersions(text))).toEqual({
      valid: "1.2.3",
      other: "3.4.5",
    });
  });

  test("treats newer versions as advisory and deprecations as failures", () => {
    expect(freshness.statusForPackage("1.0.0", "1.1.0")).toMatchObject({
      status: "advisory",
    });
    expect(freshness.statusForPackage("1.0.0", "1.0.0")).toMatchObject({
      status: "pass",
    });
    expect(freshness.statusForPackage("1.0.0", "1.1.0", "use another package")).toMatchObject({
      status: "fail",
    });
  });

  test("only treats the approved frozen SSE bridge deprecation as advisory", () => {
    const bridge = freshness.FROZEN_SSE_BRIDGE_VERSION;
    const notice =
      "This package is a frozen copy of v1's SSE transport and OAuth Authorization Server helpers for migration purposes only. Use StreamableHTTP from @modelcontextprotocol/server and a dedicated OAuth server in production. Will not receive new features.";
    expect(
      freshness.statusForDirectPackage(
        "@modelcontextprotocol/server-legacy",
        bridge,
        bridge,
        notice,
      ),
    ).toMatchObject({ status: "advisory" });
    expect(
      freshness.statusForDirectPackage(
        "@modelcontextprotocol/server-legacy",
        "0.0.0",
        "0.0.0",
        notice,
      ),
    ).toMatchObject({ status: "fail" });
    expect(
      freshness.statusForDirectPackage(
        "@modelcontextprotocol/server-legacy",
        bridge,
        bridge,
        "deprecated for an unrelated security concern",
      ),
    ).toMatchObject({ status: "fail" });
    expect(
      freshness.statusForDirectPackage("@modelcontextprotocol/server", bridge, bridge, notice),
    ).toMatchObject({ status: "fail" });
  });

  test("keeps the frozen SSE bridge exemption on the installed version", async () => {
    // A dependency update must move the exemption too, or the release gate fails after the merge.
    const installed = JSON.parse(
      await readFile("node_modules/@modelcontextprotocol/server-legacy/package.json", "utf8"),
    );
    expect(installed.version).toBe(freshness.FROZEN_SSE_BRIDGE_VERSION);
  });

  test("classifies Node lifecycle phases against release schedule dates", () => {
    const schedule = {
      start: "2024-01-01",
      lts: "2024-10-01",
      maintenance: "2025-10-01",
      end: "2027-04-30",
    };

    expect(freshness.lifecycleForNode(schedule, "2024-06-01")).toMatchObject({
      phase: "current",
      status: "pass",
    });
    expect(freshness.lifecycleForNode(schedule, "2026-01-01")).toMatchObject({
      phase: "maintenance",
      status: "pass",
    });
    expect(freshness.lifecycleForNode(schedule, "2028-01-01")).toMatchObject({
      phase: "eol",
      status: "fail",
    });
  });
});
