import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import {
  ENROLLMENT_FAILURE_REASONS,
  enrollmentFailureReason,
  isEnrollmentFailureReason,
} from "../../src/remote/enrollment-failure.js";
import { SETUP_PROBLEM_PATH, countSetupRequest } from "../../src/remote/setup-counts.js";
import { RemoteStore } from "../../src/remote/store.js";
import { withDashboardControlPlane } from "../helpers/web-dashboard-fixture.js";

const stores: RemoteStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function counts() {
  const store = new RemoteStore(":memory:");
  stores.push(store);
  return store.setupCounts;
}

function get(url: string, userAgent = ""): IncomingMessage {
  return { method: "GET", url, headers: { "user-agent": userAgent } } as IncomingMessage;
}

describe("setup totals", () => {
  test("adds up days inside the period and leaves older ones out", () => {
    const setup = counts();
    setup.add("approved", new Date("2026-12-27T23:59:00Z"));
    setup.add("approved", new Date("2026-12-27T01:00:00Z"));
    setup.add("approved", new Date("2026-12-21T12:00:00Z"));
    setup.add("connected", new Date("2026-12-20T12:00:00Z"));
    setup.add("connected", new Date("2026-11-27T12:00:00Z"));
    expect(setup.summary(new Date("2026-12-27T23:59:30Z"))).toEqual({
      last7Days: { approved: 3 },
      last30Days: { approved: 3, connected: 1 },
    });
  });

  test("counts installer downloads by our commands and opened approval pages only", () => {
    const setup = counts();
    const visit = (url: string, userAgent?: string) => {
      countSetupRequest(setup, get(url, userAgent), new URL(url, "https://example.test").pathname);
    };
    visit("/install-agent.sh", "curl/8.5.0");
    visit("/install-agent.ps1", "Mozilla/5.0 (Windows NT; tr-TR) WindowsPowerShell/5.1.26100.1");
    visit("/install-agent.ps1", "Mozilla/5.0 (compatible; Googlebot/2.1)");
    visit("/dashboard?local_enroll_port=40000&local_enroll_state=x");
    visit("/dashboard");
    expect(setup.summary().last7Days).toEqual({
      installer_unix: 1,
      installer_windows: 1,
      approval_opened: 1,
    });
  });

  test("the approval page reports a known reason; nothing else is stored", async () => {
    await withDashboardControlPlane(
      async ({ cp, ownerCookie, call, addTenant }) => {
        const report = (cookie: string | undefined, body: unknown) =>
          call("POST", SETUP_PROBLEM_PATH, cookie, body);
        expect((await report(undefined, { reason: "unknown" })).status).toBe(401);
        expect((await report(ownerCookie, { reason: "C:\\Users\\someone" })).status).toBe(400);
        expect((await report(ownerCookie, { reason: "folder_permissions" })).status).toBe(200);
        expect(cp.store.setupCounts.summary().last7Days).toEqual({ failed_folder_permissions: 1 });

        const usage = await call("GET", "/api/dashboard/usage", ownerCookie);
        expect(usage.json.setup).toMatchObject({ last30Days: { failed_folder_permissions: 1 } });
        const tenant = addTenant("tenant-1", "alice@example.test");
        expect((await call("GET", "/api/dashboard/usage", tenant)).status).toBe(403);
      },
      { prefix: "setup-counts-test-", asOwner: true },
    );
  });
});

describe("enrollment failure reasons", () => {
  test.each([
    [
      new Error("Windows supervisor path must have a private owner-controlled ACL"),
      "folder_permissions",
    ],
    [new Error("Windows private ACL verification timed out"), "folder_timeout"],
    [Object.assign(new Error("EACCES: /home/someone"), { code: "EACCES" }), "folder_create"],
    [new Error('HTTP 401: {"error":"INVALID_TOKEN"}'), "approval_expired"],
    [new Error("HTTP 404: {}"), "service_refused"],
    [new TypeError("fetch failed"), "service_unreachable"],
    [new Error("token enr_secret at C:\\Users\\someone"), "unknown"],
    ["not an error", "unknown"],
  ])("turns %s into a fixed code", (error, reason) => {
    expect(enrollmentFailureReason(error)).toBe(reason);
    expect(isEnrollmentFailureReason(reason)).toBe(true);
  });

  test("accepts no other value", () => {
    for (const value of ["constructor", "", 1, null, undefined]) {
      expect(isEnrollmentFailureReason(value)).toBe(false);
    }
    expect(ENROLLMENT_FAILURE_REASONS).toContain("unknown");
  });
});
