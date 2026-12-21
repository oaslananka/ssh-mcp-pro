import { expect, test } from "vitest";
import { DASHBOARD_PAGE_RENDER_SCRIPT } from "../../src/remote/web-dashboard-page-render-script.js";

interface AuditRow {
  time: string;
  label: string;
  severity: string;
  target: string;
  client: string;
}

/** The dashboard ships this helper as browser source; evaluate that exact text. */
function loadGrouping(): (events: unknown[]) => AuditRow[] {
  const start = DASHBOARD_PAGE_RENDER_SCRIPT.indexOf("function humanizeAuditEvent");
  const end = DASHBOARD_PAGE_RENDER_SCRIPT.indexOf("function renderLanding");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const source = DASHBOARD_PAGE_RENDER_SCRIPT.slice(start, end);
  return new Function(source + "\nreturn groupAuditEvents;")() as (events: unknown[]) => AuditRow[];
}

const base = { severity: "info", agentId: "agt_1", agentAlias: "msi" };

test("one tool call becomes one readable row with its outcome and AI app", () => {
  const group = loadGrouping();
  const rows = group([
    { ...base, eventType: "action_completed", actionId: "a1", createdAt: "2026-12-22T10:00:03Z" },
    { ...base, eventType: "action_allowed", actionId: "a1", createdAt: "2026-12-22T10:00:02Z" },
    {
      ...base,
      eventType: "action_requested",
      actionId: "a1",
      createdAt: "2026-12-22T10:00:01Z",
      metadata: { tool: "browser_list_tabs", connection_id: "c1" },
      clientName: "Claude",
    },
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    label: "browser list tabs · Completed",
    client: "Claude",
    target: "msi",
    severity: "info",
  });
  expect(rows[0]?.time).toBe("2026-12-22T10:00:03Z");
});

test("failures keep their severity and non-action events are humanized", () => {
  const group = loadGrouping();
  const rows = group([
    {
      ...base,
      severity: "warn",
      eventType: "action_denied_or_failed",
      actionId: "a2",
      createdAt: "2026-12-22T10:05:00Z",
    },
    {
      ...base,
      eventType: "action_requested",
      actionId: "a2",
      createdAt: "2026-12-22T10:04:59Z",
      metadata: { tool: "proc_exec" },
    },
    { ...base, severity: "warn", eventType: "agent_removed", createdAt: "2026-12-22T09:00:00Z" },
  ]);
  expect(rows.map((row) => row.label)).toEqual(["proc exec · Denied or failed", "Agent removed"]);
  expect(rows[0]?.severity).toBe("warn");
});

test("an action that is still running says so instead of showing three raw codes", () => {
  const group = loadGrouping();
  const rows = group([
    {
      ...base,
      eventType: "action_allowed",
      actionId: "a3",
      createdAt: "2026-12-22T10:10:01Z",
      metadata: { tool: "fs_read" },
    },
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.label).toBe("fs read · In progress");
});
