import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

describe("production deployment guardrails", () => {
  test("only a successful, verified publication on main can start production", () => {
    const docker = readFileSync(".github/workflows/docker.yml", "utf8");
    const job = docker.split("\n  deploy-production:")[1] ?? "";
    expect(job).toContain("needs: publish-ghcr");
    expect(job).toContain("vars.SSH_MCP_AUTO_DEPLOY_ENABLED == 'true'");
    expect(job).toContain("github.event_name == 'workflow_dispatch'");
    expect(job).toContain("github.ref == 'refs/heads/main'");
    expect(job).toContain("deployments: write");
    expect(job).toContain('task:"ssh-mcp-pro-hosted"');
    expect(job).toContain("Wait for the host deployment result");
    expect(job).not.toContain("tailscale");
  });

  test.runIf(process.platform === "linux")("validates production shell scripts", () => {
    for (const file of [
      "scripts/deploy-hosted.sh",
      "scripts/pull-hosted-deployment.sh",
      "scripts/verified-production-deploy.sh",
      "scripts/on-host-recovery-preflight.sh",
      "scripts/record-hosted-image.sh",
      "scripts/set-deployment-credential.sh",
    ]) {
      expect(() => execFileSync("bash", ["-n", file])).not.toThrow();
    }
  });

  test("the host accepts only the latest immutable release from the canonical workflow", () => {
    const poller = readFileSync("scripts/pull-hosted-deployment.sh", "utf8");
    expect(poller).toContain("github-actions[bot]");
    expect(poller).toContain("Publish GHCR image");
    expect(poller).toContain(".immutable == true");
    expect(poller).toContain("flock -n");
    expect(poller).toContain("Verified release is being applied");
    expect(poller).toContain("Production recovery gate is not provisioned");
  });

  test.runIf(process.platform === "linux")(
    "rejects an invalid image digest before accessing configuration",
    () => {
      const result = spawnSync(
        "bash",
        ["scripts/deploy-hosted.sh", "1.40.0", "--expected-digest=latest"],
        { encoding: "utf8" },
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Expected digest must be an immutable release digest");
    },
  );
});
