import fs from "node:fs";
import { describe, expect, test } from "vitest";

const release = fs.readFileSync(".github/workflows/release.yml", "utf8");
const docker = fs.readFileSync(".github/workflows/docker.yml", "utf8");
const registry = fs.readFileSync(".github/workflows/publish-mcp-registry.yml", "utf8");
const ci = fs.readFileSync(".github/workflows/ci.yml", "utf8");
const stores = fs.readFileSync(".github/workflows/browser-extension-publish.yml", "utf8");

function section(text: string, start: string, end: string) {
  const begin = text.indexOf(start);
  const finish = text.indexOf(end, begin + start.length);
  if (begin < 0 || finish < 0) throw new Error(`Missing workflow section ${start}`);
  return text.slice(begin, finish);
}

describe("gated release lifecycle", () => {
  test("writes detection outputs through the runner shell, not a dynamic filesystem path in JS", () => {
    const cli = fs.readFileSync("scripts/finalize-release.mjs", "utf8");
    expect(cli).not.toContain("appendFileSync");
    expect(cli).not.toContain("GITHUB_OUTPUT");
    expect(release).toContain('node scripts/finalize-release.mjs detect >> "$GITHUB_OUTPUT"');
  });

  test("avoids duplicate feature branch push and PR CI runs", () => {
    const triggers = section(ci, "on:\n", "permissions:\n");
    expect(triggers).toContain("  pull_request:");
    expect(triggers).toContain("      - main");
    expect(triggers).not.toContain("fix/**");
    expect(triggers).not.toContain("chore/**");
    expect(triggers).not.toContain("feature/**");
  });

  test("Windows installs the pnpm shim beside the selected Node runtime", () => {
    const recovery = fs.readFileSync(".github/workflows/agent-runtime-config.yml", "utf8");
    for (const job of [
      ci.split("  integration-windows:")[1],
      recovery.split("  native-windows-proof:")[1],
    ]) {
      expect(job?.split("pnpm install")[0]).toContain(
        'corepack enable --install-directory "$(dirname "$(command -v node)")" pnpm',
      );
    }
  });

  test("keeps Node 24/26 on PRs and verifies Node 22 weekly and before releases", () => {
    const matrix = section(ci, "  unit:\n", "  node22-compatibility:\n");
    expect(matrix).toContain("node: 24.24.0");
    expect(matrix).toContain("node: 26.15.0");
    expect(matrix).not.toContain("node: 22.24.0");
    expect(matrix).toContain("pnpm run test:coverage");

    const compatibility = section(ci, "  node22-compatibility:\n", "  integration:\n");
    expect(compatibility).toContain("github.event_name == 'schedule'");
    expect(compatibility).toContain("github.event_name == 'workflow_dispatch'");
    expect(compatibility).toContain("node-version: 22.24.0");
    expect(compatibility).toContain("pnpm run build");
    expect(compatibility).toContain("pnpm run test:coverage");

    const preflight = section(release, "  release-preflight:\n", "  release:\n");
    expect(preflight).toContain("Verify Node 22 release compatibility");
    expect(preflight).toContain("node-version: 22.24.0");
    expect(preflight).toContain("Restore Node 26 for release packaging");
    expect(preflight.indexOf("Verify Node 22 release compatibility")).toBeLessThan(
      preflight.indexOf("Build package, SBOM and checksums"),
    );
  });

  test("keeps SonarCloud automatic analysis separate from in-CI coverage gates", () => {
    const matrix = section(ci, "  unit:\n", "  node22-compatibility:\n");
    expect(matrix).toContain("pnpm run test:coverage");
    expect(matrix).toContain("name: coverage");
    expect(matrix).not.toContain("sonarqube-scan-action");
    expect(matrix).not.toContain("doppler_sonar");
    expect(matrix).not.toContain("SONAR_TOKEN");
    expect(ci).not.toContain("sonarqube-scan-action");
    expect(ci).not.toContain("secrets.DOPPLER_TOKEN");
  });

  test("preflights package, SBOM and provenance before release-please creates a tag", () => {
    const preflight = section(release, "  release-preflight:", "  release:\n");
    expect(preflight).toContain("pnpm run check:freshness");
    expect(preflight).toContain("pnpm run check\n");
    expect(preflight).toContain("pnpm run sbom");
    expect(preflight).toContain('cd artifacts && sha256sum "${PACKAGE_FILE}"');
    expect(preflight).toContain("cd artifacts && sha256sum sbom.cdx.json");
    expect(preflight).toContain("pnpm pack --pack-destination artifacts");
    expect(preflight).toContain("Attest package before release creation");
    expect(preflight).toContain("release-preflight-artifacts");
    const releaseJob = section(release, "  release:\n", "  release-assets:\n");
    expect(releaseJob).toContain("needs: release-preflight");
    expect(releaseJob).toContain("needs.release-preflight.result == 'success'");
  });

  test("builds and attests a standalone agent before release and verifies its bytes before upload", () => {
    const preflight = section(release, "  release-preflight:", "  release:\n");
    expect(preflight).toContain("node scripts/build-agent-runtime.mjs");
    expect(preflight).toContain("Attest standalone agent runtime before release creation");
    expect(preflight).toContain("subject-path: artifacts/ssh-mcp-pro-agent-");
    expect(preflight).toContain("agent_runtime");
    const publishing = section(release, "  release-assets:", "  publish-npm:");
    expect(publishing).toContain("ssh-mcp-pro-agent-");
    expect(publishing).toContain("gh attestation verify");
    expect(publishing).toContain("--source-digest");
    expect(publishing).toContain("--source-ref refs/heads/main");
  });
  test("push releases attach only preflight-verified artifacts and trigger Docker", () => {
    const publishing = section(release, "  release-assets:", "  publish-npm:");
    expect(publishing).toContain("release-preflight-artifacts");
    expect(publishing).toContain("sha256sum -c");
    expect(publishing).toContain("node scripts/finalize-release.mjs publish");
    expect(publishing).not.toContain("--clobber");
    expect(publishing).toContain("--predicate-type https://cyclonedx.org/bom");
    expect(publishing).toContain("cmp ");
    expect(publishing).toContain("Trigger immutable-tag Docker publication");
    expect(publishing).toContain("gh workflow run docker.yml");
    expect(publishing).not.toContain("npm publish");
    expect(publishing).not.toContain("npm stage publish");
  });

  test("automatically publishes a verified release via OIDC, retaining manual recovery", () => {
    const publishing = release.slice(release.indexOf("  publish-npm:"));
    expect(publishing).toContain("needs: [release-preflight, release-assets]");
    expect(publishing).toContain("always()");
    expect(publishing).toContain("github.event_name == 'push'");
    expect(publishing).toContain("needs.release-preflight.outputs.candidate == 'true'");
    expect(publishing).toContain("needs.release-assets.result == 'success'");
    expect(publishing).toContain("github.event_name == 'workflow_dispatch'");
    expect(publishing).toContain("github.ref == 'refs/heads/main'");
    expect(publishing).toContain("id-token: write");
    expect(publishing).toContain("gh release download");
    expect(publishing).toContain("sha256sum -c");
    expect(publishing).toContain("gh attestation verify");
    expect(publishing).toContain("commits/${TAG}");
    expect(publishing).toContain("git merge-base --is-ancestor");
    expect(publishing).toContain("already_published == 'false'");
    expect(publishing).toContain("for attempt in {1..60}; do");
    expect(publishing).toContain("npm view ");
    expect(publishing).toContain("--prefer-online");
    expect(publishing).toContain("npm publish");
    expect(publishing).not.toContain("npm stage publish");
    expect(publishing).not.toContain("AUTO_RELEASE_PUBLISH");
    expect(publishing).not.toContain("gh release upload");
    expect(publishing).toContain("gh workflow run publish-mcp-registry.yml");
  });

  test("never publishes container or registry entries for an unverified tag/version", () => {
    expect(docker).toContain('gh release view "${VERSION_TAG}"');
    expect(docker).toContain("ghcr-release-verification");
    expect(registry).toContain("Verify immutable source and GitHub release");
    expect(registry).toContain('test "$RELEASE_TAG" = "ssh-mcp-pro-v${VERSION}"');
    expect(registry).toContain("Verify npm package exists");
    expect(registry).toContain("Check whether version is already in MCP Registry");
    expect(registry).toContain("steps.registry.outputs.exists == 'false'");
    expect(registry).not.toContain("github.event_name == 'schedule'");
    expect(registry).not.toContain("  reconcile:");
  });

  test("dispatches the immutable browser extension release after npm verification", () => {
    const publishing = release.slice(release.indexOf("  publish-npm:"));
    expect(publishing).toContain("gh workflow run browser-extension-publish.yml");
    expect(publishing).toContain('--ref "$RELEASE_TAG"');
    expect(publishing.indexOf("Verify public npm version")).toBeLessThan(
      publishing.indexOf("gh workflow run browser-extension-publish.yml"),
    );
    expect(stores).toContain('gh release view "$RELEASE_TAG"');
    expect(stores).toContain("git merge-base --is-ancestor");
    expect(stores).toContain("ref: ${{ needs.package.outputs.source_sha }}");
    expect(stores).toContain("vars.BROWSER_STORE_PUBLISH != 'off'");
    expect(stores).toContain("needs.package.outputs.extension_changed == 'true'");
    expect(stores).not.toContain("BROWSER_STORE_AUTOMATION_ENABLED");
    expect(stores).toContain("refs/remotes/origin/main");
    expect(stores).toContain("GITHUB_SHA");
    expect(stores).toContain("environment: browser-stores");
  });
});
