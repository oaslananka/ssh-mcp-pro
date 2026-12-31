import { describe, expect, test } from "vitest";
import {
  allRemoteScopes,
  capabilitiesFromScopes,
  hasCapability,
  parseScopes,
} from "../../src/remote/scopes.js";
import { PUBLIC_REMOTE_SCOPES } from "../../src/remote/types.js";
import { scopeList } from "../../src/remote/http-util.js";
import {
  readOnlyConsentScope,
  resolveConsentScope,
  reviewerConsentScope,
} from "../../src/remote/oauth-consent-scopes.js";

describe("remote scope helpers", () => {
  test("browser consent requires both requested scopes and never adds computer control", () => {
    const request =
      "agents:read agents:admin shell:exec files:read files:write desktop:control browser:read browser:control";
    expect(resolveConsentScope(request, "browser")).toBe(
      "agents:read browser:read browser:control",
    );
    expect(resolveConsentScope("browser:read browser:control", "browser")).toBe(
      "browser:read browser:control",
    );
    expect(resolveConsentScope(request)).not.toContain("browser:");
    for (const scope of ["", "agents:read", "browser:read", "browser:control"]) {
      expect(() => resolveConsentScope(scope, "browser")).toThrow();
    }
  });
  test("omitted and empty scope do not grant log or file access", () => {
    expect(scopeList("")).toEqual(["hosts:read", "agents:read", "status:read"]);
    expect(scopeList("   ")).toEqual(scopeList(""));
    expect(scopeList("logs:read")).toEqual(["logs:read"]);
  });

  test("parses only supported OAuth scopes", () => {
    expect(parseScopes(undefined)).toEqual([]);
    expect(parseScopes("hosts:read unknown agents:admin")).toEqual(["hosts:read", "agents:admin"]);
  });

  test("accepts repeated whitespace without merging or granting unknown scopes", () => {
    expect(parseScopes("  hosts:read\t\tunknown\n\nfiles:read  ")).toEqual([
      "hosts:read",
      "files:read",
    ]);
  });

  test("new OAuth clients see generic device permissions, while legacy scopes still parse", () => {
    expect(PUBLIC_REMOTE_SCOPES).not.toContain("docker:manage");
    expect(PUBLIC_REMOTE_SCOPES).toContain("files:read");
    expect(PUBLIC_REMOTE_SCOPES).toContain("files:write");
    expect(PUBLIC_REMOTE_SCOPES).toContain("shell:exec");
    expect(parseScopes("docker:manage")).toEqual(["docker:manage"]);
  });

  test("browser scopes are issuable via explicit consent only and never in default read-only consent", async () => {
    const { resolveConsentScope } = await import("../../src/remote/oauth-consent-scopes.js");
    for (const scope of ["browser:read", "browser:control"]) {
      expect(PUBLIC_REMOTE_SCOPES).toContain(scope);
      expect(scopeList(scope)).toEqual([scope]);
      expect(scopeList("hosts:read " + scope)).toEqual(["hosts:read", scope]);
      expect(resolveConsentScope(`hosts:read ${scope}`, "read_only")).toBe("hosts:read");
      expect(resolveConsentScope(`hosts:read ${scope}`, "requested")).toBe(`hosts:read ${scope}`);
    }
    expect(scopeList("hosts:read docker:manage")).toEqual(["hosts:read", "docker:manage"]);
  });

  test("maps scopes to de-duplicated capabilities", () => {
    const capabilities = capabilitiesFromScopes(["agents:admin", "files:read"]);

    expect(capabilities).toContain("agent.admin");
    expect(capabilities).toContain("audit.read");
    expect(capabilities).toContain("files.read");
    expect(hasCapability(capabilities, "agent.admin")).toBe(true);
    expect(hasCapability(capabilities, "sudo.exec")).toBe(false);
    expect(allRemoteScopes()).toContain("hosts:read");
  });
});

describe("consent device choice", () => {
  test("defaults older forms to no devices and rejects unknown values", async () => {
    const { resolveConsentDevices } = await import("../../src/remote/oauth-consent-scopes.js");
    expect(resolveConsentDevices(undefined)).toBe("later");
    expect(resolveConsentDevices("later")).toBe("later");
    expect(resolveConsentDevices("all")).toBe("all");
    expect(resolveConsentDevices("current")).toBe("current");
    expect(() => resolveConsentDevices("everything")).toThrow("Invalid device choice");
  });
});

describe("default connection access is read-only", () => {
  test("keeps requested read permissions, without adding permissions", () => {
    expect(resolveConsentScope("files:read logs:read shell:exec", undefined)).toBe(
      "logs:read files:read",
    );
    expect(resolveConsentScope("files:read", undefined)).toBe("files:read");
    expect(resolveConsentScope("hosts:read", "read_only")).toBe("hosts:read");
    expect(readOnlyConsentScope("hosts:read")).toBe("hosts:read");
    expect(reviewerConsentScope("hosts:read shell:exec docker:manage")).toBe(
      "hosts:read shell:exec",
    );
    expect(readOnlyConsentScope("hosts:read files:write shell:exec")).toBe("hosts:read");
  });

  test.each([
    "files:write",
    "shell:exec",
    "sudo:exec",
    "desktop:view",
    "desktop:control",
    "agents:admin",
  ])("requires explicit elevated consent for %s", (scope) => {
    expect(() => resolveConsentScope(scope, undefined)).toThrow(
      "Read-only consent is not available",
    );
    expect(() => resolveConsentScope(scope, "read_only")).toThrow(
      "Read-only consent is not available",
    );
    expect(resolveConsentScope(scope, "requested")).toBe(scope);
  });
});
