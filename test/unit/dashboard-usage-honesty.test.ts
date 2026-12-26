import { describe, expect, test } from "vitest";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";

describe("dashboard usage", () => {
  const html = renderDashboardHtml(
    Buffer.from("null").toString("base64"),
    JSON.stringify("https://example.test/mcp"),
    JSON.stringify("https://example.test"),
  );

  test("shows no fixed price and starts without a plan", () => {
    // The plan card itself is covered in account-plans.test.ts.
    expect(html).toContain("let accountPlan = null;");
    expect(html).not.toContain("$12");
    expect(html).not.toContain("$20");
    expect(html).not.toContain("/month");
    expect(html).not.toContain("billing portal");
  });

  test("shows counted calls without a limit that nothing enforces", () => {
    expect(html).not.toContain("tool calls left this month");
    expect(html).not.toContain("usage-progress-bar");
    expect(html).not.toContain("sidebar-progress-track");
    expect(html).not.toContain("quota limits");
  });
});
