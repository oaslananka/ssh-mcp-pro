import fs from "node:fs";
import { describe, expect, test } from "vitest";

const renovate = JSON.parse(fs.readFileSync("renovate.json", "utf8")) as {
  prConcurrentLimit: number;
  branchConcurrentLimit: number;
  automerge: boolean;
  lockFileMaintenance: { automerge: boolean; addLabels: string[] };
  vulnerabilityAlerts: { labels: string[] };
  packageRules: Array<{
    description: string;
    matchUpdateTypes?: string[];
    matchManagers?: string[];
    matchDepTypes?: string[];
    matchCurrentVersion?: string;
    matchPackageNames?: string[];
    addLabels?: string[];
    minimumReleaseAge?: string;
    internalChecksFilter?: string;
    prCreation?: string;
  }>;
};
const mergify = fs.readFileSync(".mergify.yml", "utf8");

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

function queueRule(name: string): string {
  const start = mergify.indexOf(`  - name: ${name}\n`);
  if (start < 0) throw new Error(`Missing Mergify queue rule: ${name}`);
  const next = mergify.indexOf("\n  - name: ", start + 1);
  const end = next < 0 ? mergify.indexOf("\npull_request_rules:", start) : next;
  return mergify.slice(start, end < 0 ? undefined : end);
}

describe("Renovate and Mergify dependency convergence", () => {
  test("queues every dependency-bot PR by author only after all required checks", () => {
    for (const [name, author] of [
      ["renovate-dependencies", "author = renovate[bot]"],
      ["dependabot-dependencies", "author = dependabot[bot]"],
    ] as const) {
      const block = queueRule(name);
      expect(block).toContain(author);
      expect(block).toContain("merge_conditions:");
      expect(block).toContain("queue_conditions:");
      expect(block).toContain("branch_protection_injection_mode: queue");
      for (const check of requiredChecks) {
        expect(block.split(`check-success = ${check}`)).toHaveLength(3);
      }
      expect(block).not.toMatch(/label = (automerge|requires-review|runtime-risk|security)/);
      expect(block).not.toContain("files ~=");
    }
    expect(mergify).toContain("pull_request_rules:");
    expect(mergify).toContain("name: renovate-dependencies");
    expect(mergify).toContain("name: dependabot-dependencies");
    expect(mergify).toContain('- "-label = do-not-merge"');
    expect(mergify).toContain('- "-label = hold"');
  });

  test("keeps maintainer pull requests command-only behind the same checks", () => {
    const block = queueRule("maintainer");
    expect(block).toContain("author != renovate[bot]");
    expect(block).toContain("author != dependabot[bot]");
    for (const check of requiredChecks) {
      expect(block.split(`check-success = ${check}`)).toHaveLength(3);
    }
    expect(mergify).toContain("sender-permission >= write");
  });

  test("leaves merging to Mergify and keeps bot branches current", () => {
    const raw = fs.readFileSync("renovate.json", "utf8");
    expect(renovate.automerge).toBe(false);
    expect(renovate.lockFileMaintenance.automerge).toBe(false);
    expect(raw).toContain('"rebaseWhen": "behind-base-branch"');
    expect(raw).not.toContain(":separateMultipleMajorReleases");
    expect(raw).not.toContain("requires-review");
    expect(raw).not.toContain("automerge:enabled");
    expect(renovate.prConcurrentLimit).toBeLessThanOrEqual(3);
    expect(renovate.branchConcurrentLimit).toBeLessThanOrEqual(3);
  });

  test("creates eligible bot PRs when CI runs only on pull requests", () => {
    for (const description of [
      "Apply npm release-age guard to reduce supply-chain churn.",
      "Pin and group non-major GitHub Actions updates.",
    ]) {
      const guarded = rule(description);
      // PR-triggered CI has no branch checks: not-pending can defer PRs indefinitely.
      expect(guarded.prCreation).toBe("immediate");
      expect(guarded.internalChecksFilter).toBe("strict");
      expect(guarded.minimumReleaseAge).toBe("7 days");
    }
  });

  test("labels runtime-affecting updates without gating them, except Node.js runtime jumps", () => {
    const sensitive = rule(
      "Label MCP SDK and SSH/runtime-affecting dependencies; they are merged by the Mergify queue after all required checks pass.",
    );
    for (const dependency of ["@modelcontextprotocol/server", "node-ssh", "jose", "ws", "zod"]) {
      expect(sensitive.matchPackageNames).toContain(dependency);
    }
    expect(sensitive.addLabels).toEqual(["runtime-risk"]);
    expect(sensitive).not.toHaveProperty("dependencyDashboardApproval");

    const major = rule(
      "Label major version changes; the Mergify queue merges them after all required checks pass.",
    );
    expect(major).not.toHaveProperty("dependencyDashboardApproval");

    const nodeRuntime = renovate.packageRules.find(
      (entry) => entry.matchPackageNames?.length === 1 && entry.matchPackageNames[0] === "node",
    ) as { dependencyDashboardApproval?: boolean } | undefined;
    expect(nodeRuntime?.dependencyDashboardApproval).toBe(true);
    expect(renovate.vulnerabilityAlerts.labels).toContain("security");
  });

  test("keeps @types/node out of the TypeScript toolchain group", () => {
    const toolchain = rule("Group TypeScript quality toolchain updates.");
    expect(toolchain.matchPackageNames).toContain("@types/**");
    expect(toolchain.matchPackageNames).toContain("!@types/node");
  });
});
