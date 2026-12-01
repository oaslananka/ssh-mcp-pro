import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const rulesetPath = ".github/rulesets/main-protection.json";
const requiredProtectionContexts = [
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
] as const;

interface RequiredStatusCheck {
  readonly context: string;
  readonly integration_id?: number;
}

interface RulesetRule {
  readonly type: string;
  readonly parameters?: {
    readonly allowed_merge_methods?: readonly string[];
    readonly dismiss_stale_reviews_on_push?: boolean;
    readonly require_code_owner_review?: boolean;
    readonly require_last_push_approval?: boolean;
    readonly required_approving_review_count?: number;
    readonly required_review_thread_resolution?: boolean;
    readonly do_not_enforce_on_create?: boolean;
    readonly required_status_checks?: readonly RequiredStatusCheck[];
    readonly strict_required_status_checks_policy?: boolean;
  };
}

interface BranchRuleset {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly bypass_actors: readonly unknown[];
  readonly conditions: {
    readonly ref_name: {
      readonly include: readonly string[];
      readonly exclude: readonly string[];
    };
  };
  readonly rules: readonly RulesetRule[];
}

function readText(relativePath: string) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readText(relativePath)) as T;
}

function readRuleset() {
  return readJson<BranchRuleset>(rulesetPath);
}

function ruleOfType(ruleset: BranchRuleset, type: string) {
  const rule = ruleset.rules.find((candidate) => candidate.type === type);
  if (!rule) {
    throw new Error(`Missing ${type} rule in ${rulesetPath}`);
  }
  return rule;
}

function extractWorkflowJobNames(workflows: string) {
  const names: string[] = [];
  let inJobs = false;
  let currentJob: { id: string; name?: string } | undefined;

  for (const line of workflows.split("\n")) {
    if (!inJobs) {
      inJobs = line === "jobs:";
      continue;
    }

    const jobId = jobIdFromLine(line);
    if (jobId) {
      appendResolvedJobName(names, currentJob);
      currentJob = { id: jobId };
      continue;
    }

    const jobName = jobNameFromLine(line);
    if (currentJob && !currentJob.name && jobName) {
      currentJob.name = jobName;
    }
  }

  appendResolvedJobName(names, currentJob);
  return names;
}

function appendResolvedJobName(names: string[], job: { id: string; name?: string } | undefined) {
  if (job) {
    names.push(job.name ?? job.id);
  }
}

function jobIdFromLine(line: string) {
  if (!line.startsWith("  ") || line.startsWith("    ")) {
    return undefined;
  }
  const separator = line.indexOf(":", 2);
  if (separator < 3) {
    return undefined;
  }
  const id = line.slice(2, separator);
  return /^[a-zA-Z0-9_-]+$/u.test(id) ? id : undefined;
}

function jobNameFromLine(line: string) {
  const prefix = "    name:";
  if (!line.startsWith(prefix)) {
    return undefined;
  }
  const value = line.slice(prefix.length).trim();
  return value ? unquoteYamlScalar(value) : undefined;
}

function unquoteYamlScalar(value: string) {
  const trimmed = value.trim();
  const first = trimmed.at(0);
  const last = trimmed.at(-1);
  const isQuoted =
    trimmed.length >= 2 && ((first === '"' && last === '"') || (first === "'" && last === "'"));
  return isQuoted ? trimmed.slice(1, -1) : trimmed;
}

describe("GitHub branch protection ruleset configuration", () => {
  test("commits an active ruleset targeting the default branch", () => {
    expect(fs.existsSync(path.join(repoRoot, rulesetPath))).toBe(true);

    const ruleset = readRuleset();
    expect(ruleset).toMatchObject({
      name: "main-standard",
      target: "branch",
      enforcement: "active",
      bypass_actors: [{ actor_id: 285490571, actor_type: "User", bypass_mode: "pull_request" }],
      conditions: {
        ref_name: {
          include: ["~DEFAULT_BRANCH"],
          exclude: [],
        },
      },
    });
  });

  test("requires pull requests, linear history, and blocks destructive changes", () => {
    const ruleset = readRuleset();
    const ruleTypes = ruleset.rules.map((rule) => rule.type);

    expect(ruleTypes).toEqual(
      expect.arrayContaining([
        "pull_request",
        "required_status_checks",
        "non_fast_forward",
        "required_linear_history",
        "deletion",
      ]),
    );

    expect(ruleOfType(ruleset, "pull_request").parameters).toMatchObject({
      allowed_merge_methods: ["squash"],
      dismiss_stale_reviews_on_push: false,
      require_code_owner_review: false,
      require_last_push_approval: false,
      required_approving_review_count: 0,
      require_extra_approval_for_unattributed_changes: true,
      required_review_thread_resolution: true,
    });
  });

  test("requires the live workflow and external application status contexts", () => {
    const workflows = [
      readText(".github/workflows/ci.yml"),
      readText(".github/workflows/docker.yml"),
      readText(".github/workflows/codeql.yml"),
      readText(".github/workflows/mcp-registry.yml"),
      readText(".github/workflows/gitleaks.yml"),
    ].join("\n");
    const workflowJobNames = extractWorkflowJobNames(workflows);
    const statusRule = ruleOfType(readRuleset(), "required_status_checks");
    const contexts =
      statusRule.parameters?.required_status_checks?.map((check) => check.context) ?? [];

    expect(statusRule.parameters).toMatchObject({
      do_not_enforce_on_create: false,
      strict_required_status_checks_policy: true,
    });
    expect(contexts).toEqual([...requiredProtectionContexts]);
    expect(statusRule.parameters?.required_status_checks).toContainEqual({
      context: "Codacy Static Code Analysis",
      integration_id: 56611,
    });
    const ci = readText(".github/workflows/ci.yml");
    const unitMajors = [...ci.matchAll(/^\s+node_major: (\d+)$/gmu)].map((match) => match[1]);
    expect(unitMajors).toEqual(["24", "26"]);

    expect(workflowJobNames).toEqual(
      expect.arrayContaining([
        "Quality Gates",
        "Unit Tests (Node ${{ matrix.node_major }})",
        "SSH Integration",
        "Windows Command-Path Integration",
        "SSH E2E",
        "Build, SBOM, and Pack",
        "Build and smoke image",
        "Validate MCP Registry metadata",
        "Secret scan (full history)",
        "Dependency Review",
      ]),
    );
  });

  test("documents the version-controlled ruleset import path", () => {
    const contributing = readText("CONTRIBUTING.md");

    expect(contributing).toContain(rulesetPath);
    expect(contributing).toContain("https://docs.github.com");
    expect(contributing).toContain("Rulesets");
    expect(contributing).toContain("PR-only bypass");
  });
});

describe("required unit matrix reporting", () => {
  const script = path.join(repoRoot, "scripts/check-rulesets.mjs");
  function checkWorkflow(ci: string) {
    const fixture = fs.mkdtempSync(path.join(tmpdir(), "ssh-ruleset-matrix-"));
    try {
      for (const file of [
        rulesetPath,
        ".github/workflows/ci.yml",
        ".github/workflows/docker.yml",
        ".github/workflows/codeql.yml",
        ".github/workflows/mcp-registry.yml",
        ".github/workflows/gitleaks.yml",
      ]) {
        const target = path.join(fixture, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.endsWith("/ci.yml") ? ci : readText(file));
      }
      return spawnSync(process.execPath, [script], {
        cwd: fixture,
        encoding: "utf8",
        timeout: 10000,
      });
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
  test("rejects a job-level condition that can suppress required matrix check names", () => {
    const ci = readText(".github/workflows/ci.yml");
    const start = "    name: Unit Tests (Node ${{ matrix.node_major }})\n";
    for (const condition of [
      "    if: ${{ github.event.pull_request.draft == false }}\n",
      "    if: >-\n      ${{ github.event.pull_request.draft == false }}\n",
    ]) {
      const gated = ci.replace(start, start + condition);
      expect(gated).not.toBe(ci);
      const result = checkWorkflow(gated);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("required matrix job must not have a job-level condition");
    }
  });
  test("the real workflow expands both required check names even on draft pull requests", () => {
    const result = checkWorkflow(readText(".github/workflows/ci.yml"));
    expect(result.status, result.stderr).toBe(0);
  });
});
