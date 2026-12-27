import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  ENROLLMENT_FAILURE_REASONS,
  isEnrollmentFailureReason,
  type EnrollmentFailureReason,
} from "./enrollment-failure.js";
import { addNoStore, readJson } from "./http-util.js";
import type { RemotePrincipal } from "./types.js";
import { jsonResponse } from "./util.js";

/** The steps of adding a computer, in the order a person meets them. */
export const SETUP_STEPS = [
  "step_shown",
  "step_skipped",
  "step_connected",
  "installer_windows",
  "installer_unix",
  "approval_opened",
  "approved",
  "connected",
] as const;

export type SetupStep = (typeof SETUP_STEPS)[number] | `failed_${EnrollmentFailureReason}`;

const KNOWN_STEPS = new Set<string>([
  ...SETUP_STEPS,
  ...ENROLLMENT_FAILURE_REASONS.map((reason) => `failed_${reason}`),
]);

const DAY_MS = 86_400_000;

export interface SetupSummary {
  last7Days: Record<string, number>;
  last30Days: Record<string, number>;
}

/**
 * Daily totals of how far people get when they add a computer. A row holds a
 * date, a step and a number: no account, device, address or browser.
 */
export class SetupCounts {
  constructor(private readonly db: DatabaseSync) {}

  add(step: SetupStep, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO setup_counts (day, step, total) VALUES (?, ?, 1)
         ON CONFLICT(day, step) DO UPDATE SET total = total + 1`,
      )
      .run(now.toISOString().slice(0, 10), step);
  }

  /** Totals per step for the last 7 and 30 days, today included. */
  summary(now = new Date()): SetupSummary {
    return { last7Days: this.totals(7, now), last30Days: this.totals(30, now) };
  }

  private totals(days: number, now: Date): Record<string, number> {
    const first = new Date(now.getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    const rows = this.db
      .prepare("SELECT step, SUM(total) AS total FROM setup_counts WHERE day >= ? GROUP BY step")
      .all(first) as Array<{ step: string; total: number }>;
    return Object.fromEntries(
      rows.filter((row) => KNOWN_STEPS.has(row.step)).map((row) => [row.step, Number(row.total)]),
    );
  }
}

const INSTALLER_STEPS = new Map<string, SetupStep>([
  ["/install-agent.ps1", "installer_windows"],
  ["/install/remote-windows.ps1", "installer_windows"],
  ["/install-agent.sh", "installer_unix"],
  ["/install/remote-linux.sh", "installer_unix"],
  ["/install/remote-macos.sh", "installer_unix"],
]);

/** The programs our setup commands download with; crawlers and browsers use others. */
const INSTALLER_CLIENTS = ["curl/", "powershell/"];

/** Count a page or script that marks progress. */
export function countSetupRequest(
  counts: SetupCounts,
  req: IncomingMessage,
  pathname: string,
): void {
  if (req.method !== "GET") return;
  const installer = INSTALLER_STEPS.get(pathname);
  if (installer) {
    const client = (req.headers["user-agent"] ?? "").toLowerCase();
    if (INSTALLER_CLIENTS.some((name) => client.includes(name))) counts.add(installer);
  } else if (pathname === "/dashboard" && (req.url ?? "").includes("local_enroll_port=")) {
    counts.add("approval_opened");
  }
}

export const SETUP_PROBLEM_PATH = "/api/dashboard/devices/setup-problem";

/** The approval page reports why a setup stopped; only the known code is counted. */
export async function handleSetupProblem(
  store: { setupCounts: SetupCounts },
  principal: RemotePrincipal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!principal) {
    jsonResponse(res, 401, { error: "Authentication required" }, addNoStore());
    return;
  }
  const { reason } = await readJson(req);
  if (!isEnrollmentFailureReason(reason)) {
    jsonResponse(res, 400, { error: "Unknown setup problem" }, addNoStore());
    return;
  }
  store.setupCounts.add(`failed_${reason}`);
  jsonResponse(res, 200, { counted: true }, addNoStore());
}
