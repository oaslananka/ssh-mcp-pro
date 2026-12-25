import { describe, expect, test } from "vitest";
import { renderDashboardHtml } from "../../src/remote/web-dashboard-html.js";

describe("dashboard usage", () => {
  const html = renderDashboardHtml(
    Buffer.from("null").toString("base64"),
    JSON.stringify("https://example.test/mcp"),
    JSON.stringify("https://example.test"),
  );

  test("offers no paid plan while none can be bought", () => {
    expect(html).not.toContain("Upgrade to Pro");
    expect(html).not.toContain("$20");
    expect(html).not.toContain("billing portal");
  });

  test("shows counted calls without a limit that nothing enforces", () => {
    expect(html).not.toContain("tool calls left this month");
    expect(html).not.toContain("usage-progress-bar");
    expect(html).not.toContain("sidebar-progress-track");
    expect(html).not.toContain("quota limits");
  });
});
