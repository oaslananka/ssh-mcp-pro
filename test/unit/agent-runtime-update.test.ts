import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  verifyAgentRuntimeUpdate,
  stageAgentRuntimeUpdate,
  prepareAgentMigration,
  runAgentUpdateCommand,
} from "../../src/remote/agent-update-release.js";

import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";

const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro";
const tag = "ssh-mcp-pro-v1.20.0";
const filename = "ssh-mcp-pro-agent-1.20.0.mjs";
const url = "https://github.com/oaslananka/ssh-mcp-pro/releases/download/" + tag + "/" + filename;
const download = "https://release-assets.githubusercontent.com/fixture?signature=fixture";
const source = "a".repeat(40);
const bytes = Buffer.from("fixture runtime");
const digest = createHash("sha256").update(bytes).digest("hex");

function fixture() {
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-11-29T00:00:00Z",
    assets: [{ name: filename, size: bytes.length, digest: "sha256:" + digest }],
  };
  let target = download;
  let payload = Buffer.from(bytes);
  const fetcher = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const address = String(input);
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
    if (address === api + "/releases/latest") return Response.json(release);
    if (address === api + "/git/ref/tags/" + tag)
      return Response.json({ ref: "refs/tags/" + tag, object: { type: "commit", sha: source } });
    if (address === url) {
      expect(options?.redirect).toBe("manual");
      return Response.redirect(target);
    }
    if (address === download) {
      expect(options?.redirect).toBe("error");
      return new Response(new Uint8Array(payload));
    }
    throw new Error("unexpected URL");
  });
  return {
    release,
    fetcher,
    setTarget: (value: string) => {
      target = value;
    },
    setPayload: (value: Buffer) => {
      payload = value;
    },
  };
}

describe("standalone runtime update preflight", () => {
  test("checks bytes and provenance of an exact runtime release without executing it", async () => {
    const f = fixture();
    let file = "";
    const verify = vi.fn(async (path: string, sha256: string, commit: string) => {
      file = path;
      expect(readFileSync(path)).toEqual(bytes);
      expect(sha256).toBe(digest);
      expect(commit).toBe(source);
    });
    const result = await verifyAgentRuntimeUpdate("1.19.3", f.fetcher, verify);
    expect(result).toMatchObject({
      offeredVersion: "1.20.0",
      runtimeProvenance: "verified",
      activation: "not_performed",
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(false);
    expect(f.fetcher).toHaveBeenCalledTimes(4);
  });
  test("rejects a release missing a standalone runtime, without falling back to npm", async () => {
    const f = fixture();
    f.release.assets = [];
    const verify = vi.fn(async () => {});
    await expect(verifyAgentRuntimeUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(
      /runtime release asset/i,
    );
    expect(verify).not.toHaveBeenCalled();
  });
  test.each([
    "http://release-assets.githubusercontent.com/fixture",
    "https://example.invalid/fixture",
    "https://user@release-assets.githubusercontent.com/fixture",
  ])("rejects untrusted asset redirect %s", async (redirect) => {
    const f = fixture();
    f.setTarget(redirect);
    const verify = vi.fn(async () => {});
    await expect(verifyAgentRuntimeUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(
      /redirect/i,
    );
    expect(verify).not.toHaveBeenCalled();
  });
  test("rejects tampered bytes before checking provenance", async () => {
    const f = fixture();
    f.setPayload(Buffer.alloc(bytes.length, 65));
    const verify = vi.fn(async () => {});
    await expect(verifyAgentRuntimeUpdate("1.19.3", f.fetcher, verify)).rejects.toThrow(
      /integrity/i,
    );
    expect(verify).not.toHaveBeenCalled();
  });
});

test("stages the actual verified release bytes without modifying the installed agent", async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "ssh-runtime-stage-command-"));
  const config = join(root, "agent.json");
  writeFileSync(config, "fixture identity");
  try {
    const verify = vi.fn(async (file: string, sha256: string, commit: string) => {
      expect(readFileSync(file)).toEqual(bytes);
      expect(sha256).toBe(digest);
      expect(commit).toBe(source);
    });
    const result = await stageAgentRuntimeUpdate(config, "1.19.3", f.fetcher, verify);
    expect(result).toMatchObject({
      version: "1.20.0",
      activation: "not_performed",
      runtimeProvenance: "verified",
    });
    expect(readFileSync(result.runtimePath)).toEqual(bytes);
    expect(readFileSync(config, "utf8")).toBe("fixture identity");
    expect(verify).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not stage a release that is already installed", async () => {
  const f = fixture();
  const verify = vi.fn(async () => {});
  await expect(stageAgentRuntimeUpdate("unused.json", "1.20.0", f.fetcher, verify)).rejects.toThrow(
    /already current/i,
  );
  expect(verify).not.toHaveBeenCalled();
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

test("prepares an initial supervised runtime even at the installed version without changing enrollment or initializing ownership", async () => {
  const f = fixture();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-migration-preflight-"));
  const config = join(root, "agent.json");
  const identity = JSON.stringify({
    agentId: "agt_fixture",
    alias: "Fixture",
    server: "https://example.invalid",
    websocketUrl: "wss://example.invalid/api/agents/connect",
    ...generateEd25519PemKeyPair(),
    controlPlanePublicKeyPem: generateEd25519PemKeyPair().publicKeyPem,
    enrolledAt: nowIso(),
    policy: createAgentPolicy("operations"),
  });
  const runtime = Buffer.from(
    "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: 1.20.0\nfixture",
  );
  const hash = createHash("sha256").update(runtime).digest("hex");
  f.release.assets = [{ name: filename, size: runtime.length, digest: "sha256:" + hash }];
  f.setPayload(runtime);
  writeFileSync(config, identity, { mode: 0o600 });
  try {
    const verify = vi.fn(async () => {});
    const result = await prepareAgentMigration(config, "1.20.0", f.fetcher, verify);
    expect(result).toMatchObject({
      deviceId: "agt_fixture",
      baseline: { kind: "staged", version: "1.20.0", sha256: hash, sourceSha: source },
      runtimeProvenance: "verified",
      migration: "not_performed",
      nativeOwnership: "not_verified",
    });
    expect(readFileSync(config, "utf8")).toBe(identity);
    expect(existsSync(join(root, "updates", "supervisor"))).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
    const bad = Buffer.from("wrong embedded version");
    f.release.assets = [
      {
        name: filename,
        size: bad.length,
        digest: "sha256:" + createHash("sha256").update(bad).digest("hex"),
      },
    ];
    f.setPayload(bad);
    await expect(prepareAgentMigration(config, "1.20.0", f.fetcher, verify)).rejects.toThrow(
      /embedded version/i,
    );
    expect(verify).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

test("migration preparation refuses invalid enrollment before downloading anything", async () => {
  const f = fixture();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-migration-invalid-"));
  const config = join(root, "agent.json");
  writeFileSync(config, "{}", { mode: 0o600 });
  try {
    await expect(prepareAgentMigration(config, "1.20.0", f.fetcher, vi.fn())).rejects.toThrow(
      /enrollment/i,
    );
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(existsSync(join(root, "updates"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform === "linux")(
  "systemd migration inspection is read-only and rejects unsupported platforms",
  async () => {
    await expect(
      runAgentUpdateCommand(["update", "inspect-systemd"], "1.20.0", "missing-agent.json"),
    ).rejects.toThrow(/Linux user systemd preflight/i);
  },
);

test.skipIf(process.platform === "linux")(
  "systemd package preservation rejects unsupported platforms before touching files",
  async () => {
    await expect(
      runAgentUpdateCommand(["update", "backup-systemd"], "1.20.0", "missing-agent.json"),
    ).rejects.toThrow(/Linux user systemd preflight/i);
  },
);

test("native cutover requires an explicit maintenance opt-in and exact staged identity", async () => {
  await expect(
    runAgentUpdateCommand(["update", "migrate-systemd"], "1.20.0", "missing-agent.json"),
  ).rejects.toThrow(/maintenance/i);
  await expect(
    runAgentUpdateCommand(
      [
        "update",
        "migrate-systemd",
        "--maintenance",
        "agt_fixture",
        "1.20.0",
        "bad",
        "a".repeat(40),
      ],
      "1.20.0",
      "missing-agent.json",
    ),
  ).rejects.toThrow(/usage/i);
});

test.each([["constructor"], ["__proto__"], ["toString"], ["auto-status", "extra"]])(
  "update command rejects unlisted commands and unexpected arguments: %j",
  async (args) => {
    await expect(
      runAgentUpdateCommand(["update", ...args], "1.20.0", "missing-agent.json"),
    ).rejects.toThrow(/usage/i);
  },
);
