import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const dockerWorkflowPath = ".github/workflows/docker.yml";
const uploadArtifactAction = "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a";

function readText(relativePath: string) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

describe("Docker release workflow", () => {
  test("publishes a verified multi-platform GHCR image without Docker JavaScript actions", () => {
    const workflow = readText(dockerWorkflowPath);

    expect(workflow).toContain("PLATFORMS: linux/amd64,linux/arm64");
    expect(workflow).toContain("docker buildx create --name ssh-mcp-pro-check");
    expect(workflow).toContain('docker buildx build --check --platform "${PLATFORMS}" .');
    expect(workflow).toContain("publish-platform:");
    expect(workflow).toContain("runs-on: ${{ matrix.runner }}");
    expect(workflow).toContain("runner: ubuntu-24.04-arm");
    expect(workflow).toContain("runner: ubuntu-24.04");
    expect(workflow).toContain("platform: linux/amd64");
    expect(workflow).toContain("platform: linux/arm64");
    expect(workflow).toContain("docker buildx create --name ssh-mcp-pro-release");
    expect(workflow).toContain("Build and push native platform image by digest");
    expect(workflow).toContain("TARGET_PLATFORM: ${{ matrix.platform }}");
    expect(workflow).toContain('--platform "$TARGET_PLATFORM"');
    expect(workflow).toContain("push-by-digest=true,name-canonical=true,push=true");
    expect(workflow).toContain("name: ghcr-digest-${{ matrix.arch }}");
    expect(workflow).toContain("actions/download-artifact@");
    expect(workflow).toContain("docker buildx imagetools create");
    expect(workflow).toContain('AMD64_DIGEST="$(cat artifacts/digests/amd64.sha256)"');
    expect(workflow).toContain('ARM64_DIGEST="$(cat artifacts/digests/arm64.sha256)"');
    expect(workflow).toContain("--metadata-file artifacts/ghcr-image-metadata.json");
    expect(workflow).toContain("--provenance=true");
    expect(workflow).toContain("--sbom=true");
    expect(workflow).not.toContain("tonistiigi/binfmt");
    expect(workflow).not.toContain("Set up QEMU");
    expect(workflow).toContain("docker buildx imagetools inspect");
    expect(workflow).toContain(
      "/users/${GITHUB_REPOSITORY_OWNER}/packages/container/ssh-mcp-pro/versions",
    );
    expect(workflow).toContain(uploadArtifactAction);
    expect(workflow).not.toMatch(
      /docker\/(?:build-push|metadata|setup-buildx|setup-qemu)-action@/u,
    );
  });

  test("rechecks published GHCR tags without a broken-pipe exit or unbounded retries", () => {
    const workflow = readText(dockerWorkflowPath);
    expect(workflow).toContain("registry_digest() {");
    expect(workflow).toContain("for ATTEMPT in 1 2 3 4 5; do");
    expect(workflow).toContain("INSPECT_OUTPUT=");
    expect(workflow).toContain("SHORT_TAG_DIGEST=");
    expect(workflow).toContain('test "$DIGEST" = "$SHORT_TAG_DIGEST"');
    expect(workflow).not.toContain("awk '$1 == \"Digest:\" {print $2; exit}'");
    expect(workflow).toContain("Unable to verify GHCR manifest digest");
  });

  test("packages the exact public installer scripts in the runtime image and smoke-tests their bytes", () => {
    const assetCopy = "COPY scripts/install-agent.sh scripts/install-agent.ps1 ./scripts/";
    const immutableNodeImage =
      "node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f";
    {
      const dockerfile = "Dockerfile";
      const source = readText(dockerfile);
      expect(source, dockerfile).toContain(assetCopy);
      expect(source, dockerfile).toContain(immutableNodeImage);
      expect(source, dockerfile).not.toMatch(/FROM node:[^\s]+@sha256:/u);
    }
    const workflow = readText(dockerWorkflowPath);
    expect(workflow).toContain("- name: Smoke installer assets match source");
    expect(workflow).toContain("--entrypoint /bin/busybox");
    expect(workflow).toContain("sha256sum");
    expect(workflow).toContain("scripts/install-agent.sh scripts/install-agent.ps1");
  });

  test("installs patched Alpine OpenSSL libraries in both build and runtime image stages", () => {
    {
      const dockerfile = "Dockerfile";
      const source = readText(dockerfile);
      expect(source, dockerfile).toContain("'libssl3>=3.5.9-r1'");
      expect(source, dockerfile).toContain("'libcrypto3>=3.5.9-r1'");
      expect(source, dockerfile).toContain("FROM alpine-patched AS build");
      expect(source, dockerfile).toContain("FROM alpine-patched AS runtime");
    }
  });

  test("patches all BusyBox runtime packages in the pinned Alpine image", () => {
    {
      const dockerfile = "Dockerfile";
      const source = readText(dockerfile);
      for (const name of ["busybox", "busybox-binsh", "ssl_client"]) {
        expect(source, dockerfile).toContain("'" + name + ">=1.37.0-r32'");
      }
      expect(source, dockerfile).toContain(
        "RUN apk upgrade --no-cache busybox busybox-binsh ssl_client",
      );
    }
  });

  test("blocks fixable high and critical image vulnerabilities while retaining SARIF evidence", () => {
    const workflow = readText(dockerWorkflowPath);

    expect(workflow).toContain("Scan image for fixable release-blocking vulnerabilities");
    expect(workflow).toContain("severity: CRITICAL,HIGH");
    expect(workflow).toContain("ignore-unfixed: true");
    expect(workflow).toContain('exit-code: "1"');
    expect(workflow).toContain("Upload vulnerability scan results");
    expect(workflow).toContain('exit-code: "0"');
  });

  test("documents GHCR tag policy and digest-pinned usage", () => {
    const readme = readText("README.md");
    const dockerDocs = readText("docs/docker.md");

    const releaseImage = readme.match(
      /ghcr\.io\/oaslananka\/ssh-mcp-pro:(\d+\.\d+\.\d+) --version/u,
    );
    expect(releaseImage).not.toBeNull();
    expect(dockerDocs).toContain("ghcr.io/oaslananka/ssh-mcp-pro:" + releaseImage?.[1]);
    expect(readme).toContain("digest-pinned");
    expect(dockerDocs).toContain("linux/amd64");
    expect(dockerDocs).toContain("linux/arm64");
    expect(dockerDocs).toContain("does not publish a mutable `latest` tag");
    expect(dockerDocs).toContain("ghcr.io/oaslananka/ssh-mcp-pro@sha256:<release-digest>");
    expect(dockerDocs).toContain("queries the GHCR package version metadata");
  });
});
