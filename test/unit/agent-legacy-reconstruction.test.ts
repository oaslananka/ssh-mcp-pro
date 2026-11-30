import { execFileSync } from "node:child_process";
import { assertWindowsOwnedTree } from "../../src/remote/agent-windows-tree-permissions.js";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { generateEd25519PemKeyPair, nowIso } from "../../src/remote/crypto.js";
import { createAgentPolicy } from "../../src/remote/policy.js";
import {
  prepareReconstructedLegacy,
  verifyReconstructedLegacy,
  type ReconstructionRunner,
} from "../../src/remote/agent-legacy-reconstruction.js";

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-legacy-reconstruction-"));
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
  writeFileSync(config, identity, { mode: 0o600 });
  const node = join(root, "node");
  writeFileSync(node, "fixture node", { mode: 0o700 });
  const bytes = Buffer.from("verified historical archive");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const sourceSha = "a".repeat(40);
  const artifact = {
    version: "1.17.1",
    sha256,
    integrity,
    sourceSha,
    bytes,
    evidence: {
      schema: 1 as const,
      sha256,
      sourceSha,
      roots: "fixture roots",
      bundles: "fixture bundles",
    },
  };
  const depIntegrity =
    "sha512-" + createHash("sha512").update("fixture dependency").digest("base64");
  const lock = {
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "ssh-mcp-pro": "1.17.1" } },
      "node_modules/ssh-mcp-pro": {
        version: "1.17.1",
        resolved: "https://registry.npmjs.org/ssh-mcp-pro/-/ssh-mcp-pro-1.17.1.tgz",
        integrity,
      },
      "node_modules/fixture": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz",
        integrity: depIntegrity,
      },
    },
  };
  const npm = vi.fn<ReconstructionRunner>(async (args, cwd) => {
    if (args[0] === "install") {
      writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock), { mode: 0o600 });
      return "";
    }
    if (args[0] === "ci") {
      const packageDir = join(cwd, "node_modules", "ssh-mcp-pro");
      mkdirSync(join(packageDir, "dist"), { recursive: true, mode: 0o700 });
      mkdirSync(join(cwd, "node_modules", "fixture"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(packageDir, "package.json"),
        JSON.stringify({ name: "ssh-mcp-pro", version: "1.17.1" }),
        { mode: 0o600 },
      );
      writeFileSync(join(packageDir, "dist", "agent-bin.js"), "fixture entry", { mode: 0o600 });
      writeFileSync(join(cwd, "node_modules", "fixture", "index.js"), "hoisted dependency", {
        mode: 0o600,
      });
      return "";
    }
    if (args[0] === "audit")
      return JSON.stringify({
        invalid: [],
        missing: [],
        verified: [{ name: "ssh-mcp-pro", version: "1.17.1" }],
      });
    throw Error("unexpected npm action");
  });
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyId = "SHA256:fixture";
  const registryFetch = vi.fn<typeof fetch>(async (input) => {
    const address = String(input);
    if (address === "https://registry.npmjs.org/-/npm/v1/keys")
      return Response.json({
        keys: [
          {
            keyid: keyId,
            keytype: "ecdsa-sha2-nistp256",
            scheme: "ecdsa-sha2-nistp256",
            key: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
            expires: null,
          },
        ],
      });
    const name = address.includes("ssh-mcp-pro") ? "ssh-mcp-pro" : "fixture";
    const version = name === "ssh-mcp-pro" ? "1.17.1" : "1.0.0";
    const expected = name === "ssh-mcp-pro" ? integrity : depIntegrity;
    const signature = sign(
      "sha256",
      Buffer.from(name + "@" + version + ":" + expected),
      keys.privateKey,
    ).toString("base64");
    return Response.json({
      name,
      version,
      dist: {
        integrity: expected,
        tarball: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
        signatures: [{ keyid: keyId, sig: signature }],
      },
    });
  });
  const acquire = vi.fn(async () => artifact);
  return {
    root,
    config,
    identity,
    node,
    artifact,
    lock,
    npm,
    acquire,
    registryFetch,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("retains the entire verified reconstruction including hoisted dependencies and evidence, without changing enrollment", async () => {
  const f = fixture();
  try {
    const result = await prepareReconstructedLegacy(f.config, "1.17.1", {
      acquire: f.acquire,
      registryFetch: f.registryFetch,
      npm: f.npm,
      node: f.node,
    });
    expect(result).toMatchObject({
      version: "1.17.1",
      packageCount: 2,
      migration: "not_performed",
      layout: "reconstructed",
    });
    const dir = join(f.root, "legacy-reconstruction");
    expect(
      readFileSync(join(dir, process.platform === "win32" ? "node.exe" : "node"), "utf8"),
    ).toBe("fixture node");
    expect(readFileSync(join(dir, "package", "node_modules", "fixture", "index.js"), "utf8")).toBe(
      "hoisted dependency",
    );
    expect(readFileSync(join(dir, "package", "release.tgz"))).toEqual(f.artifact.bytes);
    expect(readFileSync(f.config, "utf8")).toBe(f.identity);
    expect(verifyReconstructedLegacy(f.config)).toEqual(result);
    expect(f.npm.mock.calls.map(([args]) => args[0])).toEqual(["install", "ci", "audit"]);
    expect(f.npm.mock.calls[0]![0]).toContain("--package-lock-only");
    expect(f.npm.mock.calls[1]![0]).toContain("--ignore-scripts");
    expect(f.npm.mock.calls[1]![0]).toContain("--allow-git=none");
    expect(f.npm.mock.calls[2]![0]).toContain("--include-attestations");
    await expect(
      prepareReconstructedLegacy(f.config, "1.17.1", {
        acquire: f.acquire,
        registryFetch: f.registryFetch,
        npm: f.npm,
        node: f.node,
      }),
    ).rejects.toThrow(/existing/i);
    writeFileSync(join(dir, "package", "node_modules", "fixture", "index.js"), "altered");
    expect(() => verifyReconstructedLegacy(f.config)).toThrow(/integrity/i);
  } finally {
    f.cleanup();
  }
}, 45_000);

test("rejects untrusted dependency origin or direct package integrity before installing dependencies", async () => {
  for (const change of ["origin", "integrity"]) {
    const f = fixture();
    try {
      if (change === "origin")
        f.lock.packages["node_modules/fixture"].resolved = "https://example.invalid/file.tgz";
      else
        f.lock.packages["node_modules/ssh-mcp-pro"].integrity =
          f.lock.packages["node_modules/fixture"].integrity;
      await expect(
        prepareReconstructedLegacy(f.config, "1.17.1", {
          acquire: f.acquire,
          registryFetch: f.registryFetch,
          npm: f.npm,
          node: f.node,
        }),
      ).rejects.toThrow(/lock/i);
      expect(f.npm.mock.calls.map(([args]) => args[0])).toEqual(["install"]);
      expect(existsSync(join(f.root, "legacy-reconstruction"))).toBe(false);
    } finally {
      f.cleanup();
    }
  }
}, 45_000);

test("rejects missing signature evidence before publishing the reconstruction", async () => {
  const f = fixture();
  try {
    const original = f.npm.getMockImplementation()!;
    f.npm.mockImplementation(async (args, cwd, env) =>
      args[0] === "audit"
        ? JSON.stringify({ invalid: [], missing: [{}], verified: [] })
        : original(args, cwd, env),
    );
    await expect(
      prepareReconstructedLegacy(f.config, "1.17.1", {
        acquire: f.acquire,
        registryFetch: f.registryFetch,
        npm: f.npm,
        node: f.node,
      }),
    ).rejects.toThrow(/signature/i);
    expect(existsSync(join(f.root, "legacy-reconstruction"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 45_000);

test("registry signature must bind the dependency lock integrity before npm ci", async () => {
  const f = fixture();
  try {
    f.lock.packages["node_modules/fixture"].integrity = f.artifact.integrity;
    await expect(
      prepareReconstructedLegacy(f.config, "1.17.1", {
        acquire: f.acquire,
        npm: f.npm,
        node: f.node,
        registryFetch: f.registryFetch,
      }),
    ).rejects.toThrow(/registry.*integrity/i);
    expect(f.npm.mock.calls.map(([args]) => args[0])).toEqual(["install"]);
    expect(existsSync(join(f.root, "legacy-reconstruction"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 45_000);

test("an invalid ECDSA signature is rejected before installing the dependency closure", async () => {
  const f = fixture();
  try {
    const original = f.registryFetch.getMockImplementation()!;
    f.registryFetch.mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (String(input).endsWith("/fixture/1.0.0")) {
        const metadata = (await response.json()) as { dist: { signatures: { sig: string }[] } };
        metadata.dist.signatures[0]!.sig = Buffer.from("invalid").toString("base64");
        return Response.json(metadata);
      }
      return response;
    });
    await expect(
      prepareReconstructedLegacy(f.config, "1.17.1", {
        acquire: f.acquire,
        npm: f.npm,
        node: f.node,
        registryFetch: f.registryFetch,
      }),
    ).rejects.toThrow(/signature.*integrity/i);
    expect(f.npm.mock.calls.map(([args]) => args[0])).toEqual(["install"]);
  } finally {
    f.cleanup();
  }
}, 45_000);

test.skipIf(process.platform !== "win32")(
  "Windows private retained tree rejects a descendant ACL granting access to other users",
  () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "ssh-win-private-tree-"));
    try {
      const file = join(root, "fixture.txt");
      writeFileSync(file, "fixture", { mode: 0o600 });
      expect(() => assertWindowsOwnedTree(root, "private")).not.toThrow();
      execFileSync(
        join(process.env.SystemRoot!, "System32", "icacls.exe"),
        [file, "/grant", "*S-1-1-0:(R)"],
        { stdio: "pipe", windowsHide: true, timeout: 5000 },
      );
      expect(() => assertWindowsOwnedTree(root, "private")).toThrow(/owner controlled/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
