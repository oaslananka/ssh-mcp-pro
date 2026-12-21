import fs from "node:fs";
import { describe, expect, test } from "vitest";

type Rule = {
  description: string;
  matchUpdateTypes?: string[];
  matchManagers?: string[];
  matchPackageNames?: string[];
  addLabels?: string[];
  minimumReleaseAge?: string;
  internalChecksFilter?: string;
  prCreation?: string;
  schedule?: string[];
  enabled?: boolean;
  automerge?: boolean;
  dependencyDashboardApproval?: boolean;
  groupName?: string;
};

const renovate = JSON.parse(fs.readFileSync("renovate.json", "utf8")) as {
  extends: string[];
  schedule: string[];
  prConcurrentLimit: number;
  branchConcurrentLimit: number;
  automerge: boolean;
  automergeType: string;
  platformAutomerge: boolean;
  rebaseWhen: string;
  lockFileMaintenance: { automerge?: boolean; addLabels: string[] };
  vulnerabilityAlerts: { labels: string[] };
  packageRules: Rule[];
};
const ruleset = JSON.parse(fs.readFileSync(".github/rulesets/main-protection.json", "utf8")) as {
  rules: Array<{
    type: string;
    parameters?: {
      required_status_checks?: Array<{ context: string }>;
      strict_required_status_checks_policy?: boolean;
    };
  }>;
};

function rule(description: string) {
  const match = renovate.packageRules.find((r) => r.description === description);
  if (!match) throw new Error(`Missing Renovate policy: ${description}`);
  return match;
}

const requiredChecks = [
  "Quality Gates",
  "Unit Tests (Node 26)",
  "Unit Tests (Node 24)",
  "SSH Integration",
  "Windows Command-Path Integration",
  "SSH E2E",
  "Build, SBOM, and Pack",
  "Build and smoke image",
  "Validate MCP Registry metadata",
  "Secret scan (full history)",
  "Dependency Review",
  "SonarCloud Code Analysis",
  "Codacy Static Code Analysis",
];

describe("Renovate and GitHub auto-merge dependency convergence", () => {
  test("GitHub auto-merge, not a merge bot, merges every green bot PR", () => {
    expect(renovate.automerge).toBe(true);
    expect(renovate.platformAutomerge).toBe(true);
    expect(renovate.automergeType).toBe("pr");
    expect(renovate.lockFileMaintenance.automerge).not.toBe(false);
    expect(fs.existsSync(".mergify.yml")).toBe(false);
    for (const entry of renovate.packageRules) {
      expect(entry.automerge, entry.description).not.toBe(false);
      expect(entry.dependencyDashboardApproval, entry.description).not.toBe(true);
    }
  });

  test("GitHub requires every check on an up-to-date head before it merges", () => {
    const checks = ruleset.rules.find((entry) => entry.type === "required_status_checks");
    expect(checks?.parameters?.strict_required_status_checks_policy).toBe(true);
    expect(checks?.parameters?.required_status_checks?.map((entry) => entry.context)).toEqual(
      requiredChecks,
    );
  });

  test("groups non-major updates into one weekly PR and keeps bot branches current", () => {
    const raw = fs.readFileSync("renovate.json", "utf8");
    expect(renovate.extends).toContain("group:allNonMajor");
    expect(renovate.schedule).toEqual(["* 3-6 * * 1"]);
    expect(renovate.rebaseWhen).toBe("behind-base-branch");
    expect(raw).not.toContain(":separateMultipleMajorReleases");
    expect(raw).not.toContain("requires-review");
    expect(raw).not.toContain("automerge:enabled");
    expect(renovate.prConcurrentLimit).toBeLessThanOrEqual(3);
    expect(renovate.branchConcurrentLimit).toBeLessThanOrEqual(3);
    expect(
      rule("Pin non-major GitHub Actions updates; they join the weekly non-major group.").groupName,
    ).toBeUndefined();
  });

  test("creates eligible bot PRs when CI runs only on pull requests", () => {
    for (const description of [
      "Apply npm release-age guard to reduce supply-chain churn.",
      "Pin non-major GitHub Actions updates; they join the weekly non-major group.",
    ]) {
      const guarded = rule(description);
      // PR-triggered CI has no branch checks: not-pending can defer PRs indefinitely.
      expect(guarded.prCreation).toBe("immediate");
      expect(guarded.internalChecksFilter).toBe("strict");
      expect(guarded.minimumReleaseAge).toBe("7 days");
    }
  });

  test("majors arrive monthly after 14 days, and Node.js and pnpm majors stay explicit", () => {
    const major = rule(
      "Label major version changes; they open once a month after 14 days on the registry and GitHub merges them after all required checks pass.",
    );
    expect(major.minimumReleaseAge).toBe("14 days");
    expect(major.schedule).toEqual(["* 3-6 1 * *"]);

    const runtime = rule(
      "Keep Node.js and pnpm major jumps explicit: they change engines, .nvmrc, workflows and images together.",
    );
    expect(runtime.matchPackageNames).toEqual(["node", "pnpm"]);
    expect(runtime.matchUpdateTypes).toEqual(["major"]);
    expect(runtime.enabled).toBe(false);
  });

  test("labels runtime-affecting updates without gating them", () => {
    const sensitive = rule(
      "Label MCP SDK and SSH/runtime-affecting dependencies; GitHub merges them after all required checks pass.",
    );
    for (const dependency of ["@modelcontextprotocol/server", "node-ssh", "jose", "ws", "zod"]) {
      expect(sensitive.matchPackageNames).toContain(dependency);
    }
    expect(sensitive.addLabels).toEqual(["runtime-risk"]);
    expect(renovate.vulnerabilityAlerts.labels).toContain("security");
  });

  test("keeps @types/node out of the TypeScript toolchain group", () => {
    const toolchain = rule(
      "Group TypeScript quality toolchain majors; non-major updates join the weekly non-major group.",
    );
    expect(toolchain.matchPackageNames).toContain("@types/**");
    expect(toolchain.matchPackageNames).toContain("!@types/node");
    expect(toolchain.matchUpdateTypes).toEqual(["major"]);
  });
});
