import { expect, test } from "vitest";
import { createActivityLog } from "../../apps/browser-extension/prod/activity.js";

test("activity is bounded, copied and accepts only fixed operation/outcome labels", () => {
  const activity = createActivityLog();
  for (let i = 0; i < 25; i++) activity.record("page.read", "completed");
  activity.record("private URL", "blocked");
  activity.record("page.read", "secret payload");
  const rows = activity.list();
  expect(rows).toHaveLength(20);
  expect(rows.every((row) => Object.keys(row).sort().join(",") === "operation,outcome,time")).toBe(
    true,
  );
  rows[0].operation = "mutated";
  expect(activity.list()[0].operation).toBe("page.read");
  activity.clear();
  expect(activity.list()).toEqual([]);
});
