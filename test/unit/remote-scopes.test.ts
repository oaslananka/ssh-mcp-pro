import { describe, expect, test } from "vitest";
import {
  allRemoteScopes,
  capabilitiesFromScopes,
  hasCapability,
  parseScopes,
} from "../../src/remote/scopes.js";
import { PUBLIC_REMOTE_SCOPES } from "../../src/remote/types.js";
import { scopeList } from "../../src/remote/http-util.js";

describe("remote scope helpers", () => {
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

  test("unreleased browser scopes are neither advertised nor granted by OAuth", () => {
    for (const scope of ["browser:read", "browser:control"]) {
      expect(PUBLIC_REMOTE_SCOPES).not.toContain(scope);
      expect(() => scopeList(scope)).toThrow(expect.objectContaining({ code: "INVALID_SCOPE" }));
      expect(() => scopeList("hosts:read " + scope)).toThrow(
        expect.objectContaining({ code: "INVALID_SCOPE" }),
      );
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
    expect(resolveConsentDevices(undefined)).toBe(false);
    expect(resolveConsentDevices("later")).toBe(false);
    expect(resolveConsentDevices("all")).toBe(true);
    expect(() => resolveConsentDevices("everything")).toThrow("Invalid device choice");
  });
});
