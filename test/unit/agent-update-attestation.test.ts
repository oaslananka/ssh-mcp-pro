import { describe, expect, test, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import {
  verifyPublicReleaseAttestation,
  captureVerifiedReleaseAttestation,
  verifyRetainedReleaseAttestation,
  refreshVerifiedReleaseAttestation,
  assertAttestationSupport,
  type AttestationCommand,
} from "../../src/remote/agent-update-attestation.js";
import { ReleaseSourceUnavailableError } from "../../src/remote/agent-update-http.js";

const sourceSha = "a".repeat(40);
const sha256 = "b".repeat(64);
const api = "https://api.github.com/repos/oaslananka/ssh-mcp-pro/attestations/sha256:" + sha256;
const bundle = { mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json" };
const verified = [
  {
    verificationResult: {
      signature: {
        certificate: {
          sourceRepositoryIdentifier: "1283304039",
          sourceRepositoryOwnerIdentifier: "285490571",
        },
      },
    },
  },
];
function fixture() {
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(api);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    return Response.json({ attestations: [{ bundle }] });
  });
  const command = vi.fn<AttestationCommand>(async (args, env) => {
    expect(env.GH_CONFIG_DIR).toBeTruthy();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    // gh telemetry detaches a `gh send-telemetry` child that outlives gh and
    // stays in the supervisor's cgroup.
    expect(env.GH_TELEMETRY).toBe("false");
    expect(env.DO_NOT_TRACK).toBe("true");
    if (args[1] === "trusted-root") return '{"fixture":"independent root"}\n';
    expect(args).toContain("--bundle");
    expect(args).toContain("--custom-trusted-root");
    expect(args).toContain("--deny-self-hosted-runners");
    expect(args).toContain("--source-digest");
    expect(args).toContain(sourceSha);
    expect(args).toContain("refs/heads/main");
    expect(args).toContain("oaslananka/ssh-mcp-pro/.github/workflows/release.yml");
    expect(readFileSync(args[args.indexOf("--bundle") + 1]!, "utf8")).toContain(bundle.mediaType);
    expect(readFileSync(args[args.indexOf("--custom-trusted-root") + 1]!, "utf8")).toContain(
      "independent root",
    );
    return JSON.stringify(verified);
  });
  return { fetcher, command };
}

describe("credential-free public release attestations", () => {
  test("uses independent trust roots and public bundles in an isolated configuration", async () => {
    const f = fixture();
    await verifyPublicReleaseAttestation("fixture.mjs", sha256, sourceSha, f.fetcher, f.command);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(f.command).toHaveBeenCalledTimes(2);
    expect(existsSync(f.command.mock.calls[0]![1].GH_CONFIG_DIR!)).toBe(false);
  });
  test("rejects a valid signature from a different repository identity", async () => {
    const f = fixture();
    f.command
      .mockImplementationOnce(async () => "{}")
      .mockResolvedValueOnce(
        JSON.stringify([
          {
            verificationResult: {
              signature: {
                certificate: {
                  sourceRepositoryIdentifier: "1",
                  sourceRepositoryOwnerIdentifier: "285490571",
                },
              },
            },
          },
        ]),
      );
    await expect(
      verifyPublicReleaseAttestation("fixture.mjs", sha256, sourceSha, f.fetcher, f.command),
    ).rejects.toThrow(/repository identity/i);
  });
  test("rejects missing attestations before invoking the verifier", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(Response.json({ attestations: [] }));
    await expect(
      verifyPublicReleaseAttestation("fixture.mjs", sha256, sourceSha, f.fetcher, f.command),
    ).rejects.toThrow(/attestation/i);
    expect(f.command).not.toHaveBeenCalled();
  });
  test("rejects a failed verifier and removes isolated temporary files", async () => {
    const f = fixture();
    f.command
      .mockImplementationOnce(async () => "{}")
      .mockRejectedValueOnce(new Error("fixture failure"));
    await expect(
      verifyPublicReleaseAttestation("fixture.mjs", sha256, sourceSha, f.fetcher, f.command),
    ).rejects.toThrow(/fixture failure/i);
    expect(existsSync(f.command.mock.calls[0]![1].GH_CONFIG_DIR!)).toBe(false);
  });
});

test("retains verified evidence for a later offline cryptographic replay without fetching or reacquiring trust", async () => {
  const f = fixture();
  const snapshot = await captureVerifiedReleaseAttestation(
    "fixture.mjs",
    sha256,
    sourceSha,
    f.fetcher,
    f.command,
  );
  expect(snapshot).toMatchObject({ sha256, sourceSha, schema: 1 });
  const commandsBefore = f.command.mock.calls.length;
  await verifyRetainedReleaseAttestation("fixture.mjs", sha256, sourceSha, snapshot, f.command);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.command).toHaveBeenCalledTimes(commandsBefore + 1);
  expect(f.command.mock.calls.at(-1)?.[0][1]).toBe("verify");
  await expect(
    verifyRetainedReleaseAttestation("fixture.mjs", "c".repeat(64), sourceSha, snapshot, f.command),
  ).rejects.toThrow(/identity/i);
  expect(f.command).toHaveBeenCalledTimes(commandsBefore + 1);
});

test("explicit online refresh binds fresh verification to the unchanged historical reference", async () => {
  const f = fixture();
  const historical = {
    schema: 1,
    sha256,
    sourceSha,
    roots: "old independent roots",
    bundles: "stale historical proof",
  };
  const before = JSON.stringify(historical);
  const fresh = await refreshVerifiedReleaseAttestation(
    "fixture.mjs",
    sha256,
    sourceSha,
    historical,
    f.fetcher,
    f.command,
  );
  expect(fresh).toMatchObject({ schema: 1, sha256, sourceSha });
  expect(fresh.bundles).toContain(bundle.mediaType);
  expect(JSON.stringify(historical)).toBe(before);
  await verifyRetainedReleaseAttestation("fixture.mjs", sha256, sourceSha, fresh, f.command);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.command).toHaveBeenCalledTimes(3);
  await expect(
    refreshVerifiedReleaseAttestation(
      "fixture.mjs",
      sha256,
      sourceSha,
      { ...historical, sha256: "c".repeat(64) },
      f.fetcher,
      f.command,
    ),
  ).rejects.toThrow(/identity/i);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});
test("explicit refresh does not fall back to historical proof after a fresh rejection", async () => {
  const f = fixture();
  f.command
    .mockImplementationOnce(async () => "{}")
    .mockRejectedValueOnce(Error("fresh proof rejected"));
  await expect(
    refreshVerifiedReleaseAttestation(
      "fixture.mjs",
      sha256,
      sourceSha,
      { schema: 1, sha256, sourceSha, roots: "old", bundles: "old" },
      f.fetcher,
      f.command,
    ),
  ).rejects.toThrow("fresh proof rejected");
  expect(f.command).toHaveBeenCalledTimes(2);
});

describe("release source availability", () => {
  const capture = (fetcher: typeof fetch, command: AttestationCommand) =>
    captureVerifiedReleaseAttestation("/fixture", sha256, sourceSha, fetcher, command).catch(
      (error: unknown) => error,
    );

  test.each([
    ["network failure", async () => Promise.reject(new TypeError("fetch failed"))],
    ["server error", async () => new Response("", { status: 503 })],
    ["rate limit", async () => new Response("", { status: 429 })],
    [
      "exhausted anonymous quota",
      async () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    ],
    [
      "interrupted body",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
        ),
    ],
  ])("reports a %s as unavailable", async (_name, fetcher) => {
    const f = fixture();
    expect(await capture(fetcher as typeof fetch, f.command)).toBeInstanceOf(
      ReleaseSourceUnavailableError,
    );
    expect(f.command).not.toHaveBeenCalled();
  });

  test.each([404, 403])("keeps HTTP %i a rejection", async (status) => {
    const f = fixture();
    const error = await capture(async () => new Response("", { status }), f.command);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ReleaseSourceUnavailableError);
  });

  test("a trusted root that cannot be fetched is unavailable, a missing gh is not", async () => {
    const failing = (code: number | string) => async () => {
      throw Object.assign(new Error("gh failed"), { code });
    };
    expect(await capture(fixture().fetcher, failing(1))).toBeInstanceOf(
      ReleaseSourceUnavailableError,
    );
    expect(await capture(fixture().fetcher, failing("ENOENT"))).not.toBeInstanceOf(
      ReleaseSourceUnavailableError,
    );
  });

  test("a failed verification is a rejection", async () => {
    const error = await capture(fixture().fetcher, async (args) => {
      if (args[1] === "trusted-root") return "root\n";
      throw Object.assign(new Error("verification failed"), { code: 1 });
    });
    expect(error).not.toBeInstanceOf(ReleaseSourceUnavailableError);
  });
});

test("asks the GitHub CLI for attestation support without credentials or network input", async () => {
  const command = vi.fn<AttestationCommand>(async () => "");
  await assertAttestationSupport(command);
  expect(command).toHaveBeenCalledWith(
    ["attestation", "verify", "--help"],
    expect.objectContaining({ GH_HOST: "github.com" }),
  );
  command.mockRejectedValueOnce(new Error("unknown command"));
  await expect(assertAttestationSupport(command)).rejects.toThrow("unknown command");
});
