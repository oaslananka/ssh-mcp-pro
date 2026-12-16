import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function readText(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function jobBlock(workflow: string, job: string, nextJob: string): string {
  const start = workflow.indexOf(`  ${job}:`);
  const end = workflow.indexOf(`  ${nextJob}:`, start + 1);
  if (start < 0 || end < 0) {
    throw new Error(`Unable to locate ${job} job block`);
  }
  return workflow.slice(start, end);
}

describe("fixture-backed CI execution contract", () => {
  test("limits the password-based SSH fixture to loopback without sudo or automatic restarts", () => {
    const compose = readText("docker-compose.yml");

    expect(compose).toContain('      - "127.0.0.1:2222:2222"');
    expect(compose).toContain("      - SUDO_ACCESS=false");
    expect(compose).toContain('    restart: "no"');
  });
  test("declares reusable fixture verification and result guard scripts", () => {
    const pkg = JSON.parse(readText("package.json")) as { scripts: Record<string, string> };

    expect(pkg.scripts["docker:ssh-fixture:verify"]).toBe(
      "node scripts/docker-ssh-fixture.mjs verify",
    );
    expect(pkg.scripts["docker:ssh-fixture:diagnostics"]).toBe(
      "node scripts/docker-ssh-fixture.mjs diagnostics",
    );
    expect(pkg.scripts["check:fixture-results"]).toBe(
      "node scripts/check-fixture-test-results.mjs",
    );
  });

  test("guards Linux integration and E2E execution and retains failure evidence", () => {
    const workflow = readText(".github/workflows/ci.yml");
    const integration = jobBlock(workflow, "integration", "integration-windows");
    const e2e = jobBlock(workflow, "e2e", "perf");

    for (const [job, suite] of [
      [integration, "integration"],
      [e2e, "e2e"],
    ] as const) {
      expect(job).toContain("runs-on: ubuntu-24.04");
      expect(job).toContain("pnpm run docker:ssh-fixture:verify");
      expect(job).toContain(`pnpm run check:fixture-results ${suite}`);
      expect(job).toContain(
        `pnpm run docker:ssh-fixture:diagnostics artifacts/ssh-fixture/${suite}`,
      );
      expect(job).toContain("if: ${{ failure() }}");
      expect(job).toContain("if: ${{ always() }}");
      expect(job).toContain(`artifacts/ssh-fixture/${suite}/**`);
      expect(job).toContain("retention-days: 14");
    }
  });
});

test("native recovery acceptance runs on a clean hosted Linux runner without skipping or privileged containers", () => {
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  expect(workflow).toContain("name: Native Linux recovery acceptance");
  expect(workflow).toContain("runs-on: ubuntu-24.04");
  expect(workflow).toContain("node test/helpers/native-systemd-recovery.mjs");
  expect(workflow).toContain("pnpm run build");
  expect(workflow).toContain('      - "src/remote/agent-*.ts"');
  expect(workflow).not.toContain("continue-on-error:");
  expect(workflow).not.toContain("--privileged");
});

test("native crash fixture keeps the loopback peer responsive during graceful shutdown", () => {
  const fixture = readText("test/helpers/native-systemd-recovery.mjs");
  const worker = readText("test/helpers/native-systemd-recovery-worker.mjs");
  expect(fixture).toContain("await stopUnit(unit)");
  expect(fixture).not.toContain('systemctl("stop", unit)');
  expect(fixture).toContain("fixture.awaitStopped()");
  expect(worker).toContain('state === "stopped"');
});

test("native acceptance exercises the owner request and a subsequent normal restart", () => {
  const fixture = readText("test/helpers/native-systemd-recovery.mjs");
  const entry = readText("test/helpers/native-systemd-recovery-entry.mjs");
  expect(fixture).toContain("prepareSystemdOwnerRecovery");
  expect(fixture).toContain("buildSystemdTrialDefinition");
  expect(fixture).toContain("supervisor-recovery-request.json");
  expect(fixture).toContain("PASS: owner authorization");
  expect(entry).toContain("runSystemdSupervisor");
  expect(entry).not.toContain("proveOwnership:");
});

test("expired owner authorization fixture is created exclusively rather than rewriting an existing request", () => {
  const fixture = readText("test/helpers/native-systemd-recovery.mjs");
  expect(fixture).toContain("authorizeSystemdRecoveryRequest(");
  expect(fixture).not.toContain("writeFileSync(request,");
});

test("native Windows proof executes real named job membership checks on a hosted runner", () => {
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  const fixture = readText("test/helpers/native-windows-job-recovery.mjs");
  expect(workflow).toContain("name: Native Windows recovery proof");
  expect(workflow).toContain("runs-on: windows-2022");
  expect(workflow).toContain("node test/helpers/native-windows-job-recovery.mjs");
  expect(fixture).toContain("createWindowsContainment()");
  expect(fixture).toContain("assertRecoveryOwnership");
  expect(fixture).toContain("PASS: Windows native job recovery proof");
});

test("native Windows fixture never accepts a filesystem root from CLI arguments", () => {
  const fixture = readText("test/helpers/native-windows-job-recovery.mjs");
  expect(fixture).toContain("fixtureRoot(process.cwd())");
  expect(fixture).not.toContain('"--probe", root');
  expect(fixture).not.toContain("probe(root, mode");
  expect(fixture).toContain("inspectExternalWindowsAgents()");
  expect(fixture).toContain("PASS: external agent process exclusion");
});

test("Windows fixture canonicalizes native short path aliases while retaining its temporary directory boundary", () => {
  const fixture = readText("test/helpers/native-windows-job-recovery.mjs");
  expect(fixture).toContain("realpathSync.native(tmpdir())");
  expect(fixture).toContain("realpathSync.native(path)");
  expect(fixture).toContain("lstatSync(path).isDirectory()");
  expect(fixture).toContain("dirname(actual).toLowerCase(), temp.toLowerCase()");
  expect(fixture).toContain("leaf.length === fixturePrefix.length + 6");
});

test("Windows ACL checks and fixtures do not require PowerShell Security module autoload", () => {
  const permissions = readText("src/remote/agent-supervisor-permissions.ts");
  const fixture = readText("test/helpers/private-supervisor-fixture.ts");
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  expect(permissions).toContain("[IO.Directory]::GetAccessControl");
  expect(permissions).toContain("[IO.File]::GetAccessControl");
  expect(permissions).not.toContain("Get-Acl");
  const tree = readText("src/remote/agent-windows-tree-permissions.ts");
  expect(tree).toContain("[IO.Directory]::GetAccessControl");
  expect(tree).toContain("[IO.File]::GetAccessControl");
  expect(tree).not.toContain("Get-Acl");
  expect(fixture).toContain("[IO.Directory]::SetAccessControl");
  expect(fixture).not.toContain("Set-Acl");
  expect(workflow).toContain("test/unit/agent-windows-lease-recovery.test.ts");
  expect(workflow).toContain("test/unit/agent-windows-owner-recovery.test.ts");
});

test("hosted Windows owner recovery exercises the actual task, single-use request and signed runtime", () => {
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  const fixture = readText("test/helpers/native-windows-owner-recovery.mjs");
  const task = readText("test/helpers/native-windows-owner-task-fixture.mjs");
  const entry = readText("test/helpers/native-windows-owner-recovery-entry.mjs");
  expect(workflow).toContain("node test/helpers/native-windows-owner-recovery.mjs");
  expect(task).toContain('process.env.RUNNER_ENVIRONMENT, "github-hosted"');
  expect(task).toContain("Existing standard task; refusing fixture");
  expect(task).toContain("Fixture task definition changed");
  expect(task).toContain("assertFixtureRoot(root)");
  expect(task).toContain('assertWindowsOwnedTree(node, "tool", false)');
  expect(task).toContain('flag: "wx"');
  expect(fixture).toContain("prepareFixtureNode(root)");
  expect(fixture).not.toContain("trustedNode:");
  expect(fixture).toContain("prepareWindowsOwnerRecovery");
  expect(fixture).toContain("authorizeWindowsRecoveryRequest(");
  expect(fixture).toContain("createAgentReadyProof");
  expect(fixture).toContain("fixture.gracefulStop()");
  expect(fixture).toContain("PASS: Windows owner authorization");
  expect(entry).toContain("runWindowsSupervisor");
  expect(entry).not.toContain("proveOwnership:");
  expect(entry).not.toContain("assertNoOtherAgents:");
  expect(entry).not.toContain("consumeRecovery:");
});

test("Windows native browser bridge and ancestor ACL regressions run on the hosted Windows runner", () => {
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  const job = workflow.slice(workflow.indexOf("  native-windows-proof:"));
  expect(job).toContain("runs-on: windows-2022");
  expect(job).toContain(
    "pnpm exec vitest run --project unit test/unit/agent-browser-local-bridge.test.ts --maxWorkers=1",
  );
  expect(workflow.match(/- "test\/unit\/agent-browser-local-bridge\.test\.ts"/gu)).toHaveLength(2);
  expect(job).not.toContain("continue-on-error:");
});

test("native disabled-original proof uses an isolated task without starting it", () => {
  const workflow = readText(".github/workflows/agent-runtime-config.yml");
  const fixture = readText("test/helpers/native-windows-owner-disabled-original.mjs");
  expect(workflow).toContain("node test/helpers/native-windows-owner-disabled-original.mjs");
  expect(fixture).toContain("assertHostedRunner()");
  expect(fixture).toContain("maintenance.assertDisabledOriginal(stopped, original)");
  expect(fixture).toContain("maintenance.replace(stopped, action)");
  expect(fixture).toContain("Unregister-ScheduledTask");
  expect(fixture).not.toContain("Start-ScheduledTask");
  expect(fixture).not.toContain("maintenance.start(");
});
