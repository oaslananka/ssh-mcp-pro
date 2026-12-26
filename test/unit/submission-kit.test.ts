import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildKit,
  checkLimits,
  checkLive,
  collectKit,
  openSteps,
  renderChecklist,
} from "../../scripts/lib/submission-kit.mjs";

const root = resolve(__dirname, "../..");

type Kit = ReturnType<typeof collectKit>;

function liveFetch(overrides: Record<string, { status: number; body?: unknown; header?: string }>) {
  return async (url: string | URL | Request) => {
    const key = String(url);
    const hit = overrides[key] ?? { status: 404 };
    return new Response(JSON.stringify(hit.body ?? {}), {
      status: hit.status,
      headers: hit.header ? { "www-authenticate": hit.header } : {},
    });
  };
}

function healthyServer(kit: Kit) {
  const wellKnown = `${kit.origin}/.well-known/oauth-protected-resource`;
  return liveFetch({
    [kit.urls.privacy]: { status: 200 },
    [kit.urls.terms]: { status: 200 },
    [kit.urls.support]: { status: 200 },
    [kit.urls.challenge]: { status: 200 },
    [`${kit.origin}/.well-known/oauth-authorization-server`]: {
      status: 200,
      body: {
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        registration_endpoint: `${kit.origin}/oauth/register`,
      },
    },
    [wellKnown]: { status: 200, body: { resource: kit.endpoints.full } },
    [`${wellKnown}/mcp/devices`]: { status: 200, body: { resource: kit.endpoints.directory } },
    [kit.endpoints.directory]: {
      status: 401,
      header: `Bearer resource_metadata="${wellKnown}/mcp/devices"`,
    },
    [`${wellKnown}/mcp/inspect`]: { status: 200, body: { resource: kit.endpoints.inspect } },
    [kit.endpoints.full]: { status: 401, header: `Bearer resource_metadata="${wellKnown}"` },
    [kit.endpoints.inspect]: {
      status: 401,
      header: `Bearer resource_metadata="${wellKnown}/mcp/inspect"`,
    },
  });
}

describe("submission kit", () => {
  test("reads the real manifests and finds no field-limit problem", () => {
    const kit = collectKit(root);
    expect(kit.endpoints.inspect).toBe(`${kit.endpoints.full}/inspect`);
    expect(kit.endpoints.directory).toBe(`${kit.endpoints.full}/devices`);
    const upload = [kit.openai.plugin, kit.claude.plugin, kit.claude.readme].map((part) =>
      JSON.stringify(part),
    );
    expect(upload.join()).not.toMatch(/\$\s?\d|upgrade|free trial/iu);
    expect(kit.cases.positive).toHaveLength(5);
    expect(kit.cases.negative).toHaveLength(3);
    expect(checkLimits(kit)).toEqual([]);
  });

  test("reports documented limits that are exceeded", () => {
    const kit = collectKit(root);
    kit.openai.interface.shortDescription = "x".repeat(31);
    kit.cases.positive.pop();
    kit.claude.plugin.description = "y".repeat(201);
    const problems = checkLimits(kit);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("OpenAI shortDescription is 31 characters (limit 30)"),
        expect.stringContaining("need exactly 5 positive review cases"),
        expect.stringContaining("Claude description (one-liner) is 201 characters (limit 200)"),
      ]),
    );
  });

  test("lists every readiness flag still false as a step", () => {
    const kit = collectKit(root);
    const flags = openSteps(kit).map((step: { flag: string }) => step.flag);
    for (const [platform, data] of Object.entries(kit.readiness)) {
      const open = Object.entries((data as { submission: Record<string, unknown> }).submission)
        .filter(([, value]) => value === false)
        .map(([flag]) => flag);
      expect(
        open.every((flag) => flags.includes(flag)),
        platform,
      ).toBe(true);
    }
  });

  test("passes every live check against a healthy server", async () => {
    const kit = collectKit(root);
    const results = await checkLive(kit, healthyServer(kit) as typeof fetch);
    expect(results.filter((check: { level: string }) => check.level !== "pass")).toEqual([]);
  });

  test("flags an undeployed inspection resource and a missing domain challenge", async () => {
    const kit = collectKit(root);
    const wellKnown = `${kit.origin}/.well-known/oauth-protected-resource`;
    const server = liveFetch({
      [kit.urls.privacy]: { status: 200 },
      [kit.urls.terms]: { status: 200 },
      [kit.urls.support]: { status: 200 },
      [wellKnown]: { status: 200, body: { resource: kit.endpoints.full } },
      [kit.endpoints.full]: { status: 401, header: `Bearer resource_metadata="${wellKnown}"` },
    });
    const results = await checkLive(kit, server as typeof fetch);
    const failing = results.filter((check: { level: string }) => check.level !== "pass");
    expect(failing.map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining([
        "authorization server metadata",
        "/mcp/devices protected-resource metadata",
        "/mcp/devices 401 challenge",
        "/mcp/inspect protected-resource metadata",
        "/mcp/inspect 401 challenge",
        "OpenAI domain challenge",
      ]),
    );
    expect(
      failing.find((check: { name: string }) => check.name === "OpenAI domain challenge").level,
    ).toBe("warn");
  });

  test("builds verified bundles and a checklist without any credential", () => {
    const out = mkdtempSync(join(tmpdir(), "kit-"));
    try {
      const { bundles, problems } = buildKit({ root, outDir: out });
      expect(problems).toEqual([]);
      expect(bundles.map((bundle: { name: string }) => bundle.name)).toEqual([
        expect.stringMatching(/chatgpt-plugin-\d+\.\d+\.\d+\.zip$/u),
        expect.stringMatching(/claude-plugin-\d+\.\d+\.\d+\.zip$/u),
        expect.stringMatching(/antigravity-plugin-\d+\.\d+\.\d+\.zip$/u),
      ]);
      const checklist = readFileSync(join(out, "SUBMISSION.md"), "utf8");
      expect(checklist).toContain("| URL https://ssh-mcp-pro.oaslananka.dev/mcp/devices |");
      expect(checklist).toContain("Positive (5):");
      expect(checklist).toContain("Negative (3):");
      expect(checklist).not.toMatch(/password\s*[:=]\s*\S+/iu);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("renders without bundles or live results", () => {
    const text = renderChecklist(collectKit(root));
    expect(text).toContain("Not built in this run.");
    expect(text).not.toContain("## Live server checks");
  });
});
