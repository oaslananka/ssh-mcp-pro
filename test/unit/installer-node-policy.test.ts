import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  MIN_NODE_VERSION,
  SUPPORTED_NODE_MAJORS,
  evaluateNodeVersion,
} from "../../src/node-policy.js";

describe("single Node.js support policy", () => {
  test("matches package.json engines.node and enforces >=22.24.0 boundary", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toBe(`>=${MIN_NODE_VERSION}`);
    expect(SUPPORTED_NODE_MAJORS).toEqual([22, 24, 26]);

    expect(evaluateNodeVersion("20.19.0")).toMatchObject({ ok: false, supportedMajor: false });
    expect(evaluateNodeVersion("22.22.0")).toMatchObject({ ok: false, supportedMajor: false });
    expect(evaluateNodeVersion("22.23.9")).toMatchObject({ ok: false, supportedMajor: false });
    expect(evaluateNodeVersion("22.24.0")).toMatchObject({ ok: true, supportedMajor: true });
    expect(evaluateNodeVersion("24.24.0")).toMatchObject({ ok: true, supportedMajor: true });
    expect(evaluateNodeVersion("25.1.0")).toMatchObject({ ok: true, supportedMajor: false });
    expect(evaluateNodeVersion("26.15.0")).toMatchObject({ ok: true, supportedMajor: true });
    expect(evaluateNodeVersion("invalid")).toMatchObject({ ok: false, supportedMajor: false });
  });

  test("aligns PowerShell and Bash installers to >=22.24.0, macOS guard, portable gh, and WSL notice", () => {
    const ps1 = readFileSync("scripts/install-agent.ps1", "utf8");
    const sh = readFileSync("scripts/install-agent.sh", "utf8");

    expect(ps1).not.toContain("22.22");
    expect(ps1).toContain("22.24.0");
    expect(ps1).toContain("-NoAutoUpdate");

    expect(sh).not.toContain("22.22");
    expect(sh).toContain("22.24.0");
    expect(sh).toContain('if [[ "$(uname -s)" == "Darwin" ]]; then');
    expect(sh).toContain("/usr/local/bin/gh");
    expect(sh).toContain("--no-auto-update");
    expect(sh).toContain("WSL detected");
  });
});
