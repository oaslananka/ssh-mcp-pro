import { sanitizeTerminalLine, StreamingSecretRedactor } from "./agent-terminal-sanitize.js";

export type LiveTerminalLabel =
  | "READY"
  | "CONN"
  | "JOB"
  | "stdout"
  | "stderr"
  | "DONE"
  | "ERROR"
  | "WARN"
  | "TIMEOUT"
  | "CANCELED";

export interface LiveTerminalOptions {
  write?: ((text: string) => void) | undefined;
  isTTY?: boolean | undefined;
  noColor?: boolean | undefined;
  columns?: number | undefined;
  version?: string | undefined;
  hideCommands?: boolean | undefined;
  verbose?: boolean | undefined;
  maxLiveBytesPerJob?: number | undefined;
  now?: (() => Date) | undefined;
}

interface ActiveJobStream {
  shortId: string;
  stdout: StreamingSecretRedactor;
  stderr: StreamingSecretRedactor;
  streamedBytes: number;
  droppedBytes: number;
  dropNoticeShown: boolean;
}

interface JobFinishInput {
  status: "ok" | "error";
  exit_code?: number | undefined;
  error_code?: string | undefined;
  truncated?: boolean | undefined;
}

const DEFAULT_MAX_LIVE_BYTES_PER_JOB = 256 * 1024;
const DEFAULT_COLUMNS = 80;
const MIN_COLUMNS = 48;
const BODY_INDENT = 19; // "HH:MM:SS  LABEL     " = 8 + 2 + 8 + 1

const SECURITY_EVENTS = new Set([
  "signature_rejected",
  "connection_denied",
  "policy_rejected",
  "action_rejected",
  "message_rejected",
]);

function paintText(text: string, code: string, color: boolean): string {
  return color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function labelColorCode(label: LiveTerminalLabel): string {
  switch (label) {
    case "READY":
    case "DONE":
      return "32";
    case "CONN":
    case "stdout":
      return "36";
    case "JOB":
      return "35";
    case "WARN":
    case "TIMEOUT":
    case "CANCELED":
      return "33";
    case "ERROR":
    case "stderr":
      return "31";
  }
}

function statusToneCode(statusText: string): string {
  if (statusText === "Connected") return "32;1";
  if (statusText === "Connecting" || statusText === "Authenticating") return "36;1";
  return "33;1";
}

function labelForLevel(level: "info" | "ok" | "warn" | "error"): LiveTerminalLabel {
  if (level === "ok") return "READY";
  if (level === "error") return "ERROR";
  if (level === "warn") return "WARN";
  return "CONN";
}

function resultLabelFor(result: JobFinishInput): LiveTerminalLabel {
  if (result.error_code === "COMMAND_TIMEOUT" || result.exit_code === 124) return "TIMEOUT";
  if (result.error_code === "ACTION_CANCELED" || result.error_code === "CANCELED") {
    return "CANCELED";
  }
  const nonZero = typeof result.exit_code === "number" && result.exit_code !== 0;
  return result.status === "error" || nonZero ? "ERROR" : "DONE";
}

function formatJobDisplay(tool: string, commandOrSummary: string, hideCommands: boolean): string {
  const safe = sanitizeTerminalLine(commandOrSummary);
  if (hideCommands) return `[${tool}] ${safe}`;
  const isCommandTool =
    tool === "run_shell" || tool === "run_shell_as_root" || tool === "process_start";
  return isCommandTool ? `> ${safe}` : `${tool.toUpperCase()}  ${safe}`;
}

function formatClock(date: Date): string {
  return date.toISOString().slice(11, 19);
}

function formatDuration(ms: number): string {
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(2)} s`;
  return `${Math.max(0, Math.round(ms))} ms`;
}

function shortActionId(actionId: string): string {
  const cleaned = actionId
    .replace(/^act_/u, "")
    .replaceAll(/[^a-zA-Z0-9_-]/gu, "")
    .slice(0, 8);
  return cleaned || "job";
}

/** Wrap text without clipping long tokens/paths, preserving indentation on continuation rows. */
export function wrapBodyText(text: string, width: number): string[] {
  const safeWidth = Math.max(16, width);
  if (text.length <= safeWidth) return [text];
  const rows: string[] = [];
  let remaining = text;
  while (remaining.length > safeWidth) {
    let breakAt = remaining.lastIndexOf(" ", safeWidth);
    if (breakAt <= Math.floor(safeWidth * 0.35)) {
      breakAt = safeWidth;
    }
    const piece = remaining.slice(0, breakAt).trimEnd();
    rows.push(piece);
    remaining = remaining.slice(breakAt).replace(/^ /u, "");
  }
  if (remaining.length > 0 || rows.length === 0) {
    rows.push(remaining);
  }
  return rows;
}

export class LiveTerminalRenderer {
  private readonly writeFn: (text: string) => void;
  private readonly nowFn: () => Date;
  private readonly maxLiveBytesPerJob: number;
  private readonly version: string;
  private readonly activeJobs = new Map<string, ActiveJobStream>();
  private headerPrinted = false;
  private headerUpdatableInPlace = false;
  private alias = "device";
  private profile = "read-only";
  private policyVersion = 1;
  private statusText = "Connecting";
  private lastTransientKey: string | null = null;
  private lastTransientCount = 0;
  private firstTransientReason: string | null = null;

  constructor(private readonly options: LiveTerminalOptions = {}) {
    this.writeFn =
      options.write ??
      ((text) => {
        process.stdout.write(text);
      });
    this.nowFn = options.now ?? (() => new Date());
    this.maxLiveBytesPerJob = options.maxLiveBytesPerJob ?? DEFAULT_MAX_LIVE_BYTES_PER_JOB;
    this.version = options.version ?? "";
  }

  private isTty(): boolean {
    return this.options.isTTY ?? Boolean(process.stdout.isTTY);
  }

  private useColor(): boolean {
    if (this.options.noColor !== undefined) return !this.options.noColor && this.isTty();
    if (process.env.NO_COLOR || process.env.TERM === "dumb") return false;
    return this.isTty();
  }

  private columns(): number {
    let detected = DEFAULT_COLUMNS;
    if (typeof this.options.columns === "number") {
      detected = this.options.columns;
    } else if (typeof process.stdout.columns === "number") {
      detected = process.stdout.columns;
    }
    return Math.max(MIN_COLUMNS, detected);
  }

  private headerLine(): string {
    const color = this.useColor();
    const prefix = color ? paintText("›", "36;1", true) : ">";
    const ver = this.version ? ` ${this.version}` : "";
    const statusDot = color ? "●" : "*";
    const statusBadge = paintText(
      `${statusDot} ${this.statusText}`,
      statusToneCode(this.statusText),
      color,
    );
    const title = paintText(`SSH MCP Pro${ver}`, "1", color);
    const meta = `${this.alias} / ${this.profile} (v${this.policyVersion})`;
    return `${prefix} ${title}  ·  ${meta}  ·  ${statusBadge}`;
  }

  /** Print the slim top status bar once; subsequent reconnects update status without repeating boxes. */
  renderHeader(
    alias: string,
    profile: string,
    policyVersion: number,
    status = "Connecting",
    verboseHint?: { logPath?: string | undefined },
  ): void {
    this.alias = sanitizeTerminalLine(alias).slice(0, 32) || "device";
    this.profile = sanitizeTerminalLine(profile).slice(0, 24) || "standard";
    this.policyVersion = policyVersion;
    this.statusText = status;

    if (this.headerPrinted) {
      this.updateStatus(status);
      return;
    }

    this.headerPrinted = true;
    const line = this.headerLine();
    if (this.isTty() && this.useColor() && !this.options.verbose) {
      this.writeFn(line);
      this.headerUpdatableInPlace = true;
      return;
    }

    const rule = "─".repeat(Math.min(this.columns(), 76));
    this.writeFn(`${line}\n`);
    if (this.options.verbose && verboseHint?.logPath) {
      this.writeFn(paintText(`  log: ${verboseHint.logPath}`, "2", this.useColor()) + "\n");
    }
    this.writeFn(paintText(rule, "2", this.useColor()) + "\n");
  }

  updatePolicy(profile: string, policyVersion: number): void {
    this.profile = sanitizeTerminalLine(profile).slice(0, 24) || this.profile;
    this.policyVersion = policyVersion;
    if (this.headerUpdatableInPlace) {
      this.writeFn(`\r\u001b[2K${this.headerLine()}`);
    }
  }

  updateStatus(status: string): void {
    this.statusText = status;
    if (this.headerUpdatableInPlace) {
      this.writeFn(`\r\u001b[2K${this.headerLine()}`);
    }
  }

  private commitInlineHeader(): void {
    if (!this.headerUpdatableInPlace) return;
    this.headerUpdatableInPlace = false;
    const rule = "─".repeat(Math.min(this.columns(), 76));
    this.writeFn("\n" + paintText(rule, "2", this.useColor()) + "\n");
  }

  private emitLine(
    label: LiveTerminalLabel,
    body: string,
    opts?: { boldBody?: boolean; dividerBefore?: boolean },
  ): void {
    this.commitInlineHeader();
    const color = this.useColor();
    const cols = this.columns();
    if (opts?.dividerBefore) {
      this.writeFn(paintText("─".repeat(Math.min(cols, 56)), "2", color) + "\n");
    }
    const clock = paintText(formatClock(this.nowFn()), "2", color);
    const labelText = paintText(label.padEnd(8), labelColorCode(label), color);
    const bodyWidth = Math.max(16, cols - BODY_INDENT);
    const wrapped = wrapBodyText(body, bodyWidth);
    const continuationPad = " ".repeat(BODY_INDENT);
    for (let i = 0; i < wrapped.length; i += 1) {
      const rawPiece = wrapped.at(i) ?? "";
      const piece = opts?.boldBody ? paintText(rawPiece, "1", color) : rawPiece;
      if (i === 0) {
        this.writeFn(`${clock}  ${labelText} ${piece}\n`);
      } else {
        this.writeFn(`${continuationPad}${piece}\n`);
      }
    }
  }

  private emitTransientWarning(event: string, clean: string): void {
    this.updateStatus("Reconnecting");
    const key = `${event}:${clean}`;
    if (this.lastTransientKey === key) {
      this.lastTransientCount += 1;
      const firstNote =
        this.firstTransientReason && this.firstTransientReason !== clean
          ? ` (first: ${this.firstTransientReason}, repeat ×${this.lastTransientCount})`
          : ` (repeat ×${this.lastTransientCount})`;
      this.emitLine("WARN", clean + firstNote);
      return;
    }
    this.firstTransientReason ??= clean;
    this.lastTransientKey = key;
    this.lastTransientCount = 1;
    this.emitLine("WARN", clean);
  }

  emitStatusEvent(level: "info" | "ok" | "warn" | "error", event: string, message: string): void {
    const clean = sanitizeTerminalLine(message);
    if (event === "agent_ready") {
      this.lastTransientKey = null;
      this.lastTransientCount = 0;
      this.firstTransientReason = null;
      this.updateStatus("Connected");
      this.emitLine("READY", clean);
      return;
    }
    if (event === "transport_open" || event === "agent_starting") {
      this.updateStatus(event === "transport_open" ? "Authenticating" : "Connecting");
      if (!this.headerUpdatableInPlace) this.emitLine("CONN", clean);
      return;
    }
    if (event === "disconnected" || event === "socket_error" || event === "reconnecting") {
      this.emitTransientWarning(event, clean);
      return;
    }
    if (SECURITY_EVENTS.has(event)) {
      this.lastTransientKey = null;
      this.lastTransientCount = 0;
      this.emitLine(level === "error" ? "ERROR" : "WARN", clean);
      return;
    }
    this.emitLine(labelForLevel(level), clean);
  }

  startJob(actionId: string, tool: string, commandOrSummary: string, cwd?: string): void {
    const shortId = shortActionId(actionId);
    this.activeJobs.set(actionId, {
      shortId,
      stdout: new StreamingSecretRedactor(),
      stderr: new StreamingSecretRedactor(),
      streamedBytes: 0,
      droppedBytes: 0,
      dropNoticeShown: false,
    });
    const display = formatJobDisplay(tool, commandOrSummary, Boolean(this.options.hideCommands));
    this.emitLine("JOB", `#${shortId}  ${display}`, { boldBody: true, dividerBefore: true });
    if (cwd && !this.options.hideCommands && this.options.verbose) {
      this.emitLine("CONN", `#${shortId}  cwd: ${sanitizeTerminalLine(cwd)}`);
    }
  }

  pushOutputChunk(actionId: string, stream: "stdout" | "stderr", chunk: Buffer): void {
    const job = this.activeJobs.get(actionId);
    if (!job || chunk.length === 0) return;

    const remaining = this.maxLiveBytesPerJob - job.streamedBytes;
    if (remaining <= 0) {
      job.droppedBytes += chunk.length;
      if (!job.dropNoticeShown) {
        job.dropNoticeShown = true;
        this.emitLine(
          "WARN",
          `${this.jobPrefix(job)}live output limit reached; additional output will be summarized at finish`,
        );
      }
      return;
    }

    let accepted = chunk;
    if (chunk.length > remaining) {
      accepted = chunk.subarray(0, remaining);
      job.droppedBytes += chunk.length - remaining;
    }
    job.streamedBytes += accepted.length;

    const redactor = stream === "stdout" ? job.stdout : job.stderr;
    for (const line of redactor.write(accepted)) {
      this.emitLine(stream, `${this.jobPrefix(job)}${line}`);
    }
  }

  private flushJobStreams(job: ActiveJobStream, prefix: string): void {
    for (const line of job.stdout.flush()) {
      this.emitLine("stdout", `${prefix}${line}`);
    }
    for (const line of job.stderr.flush()) {
      this.emitLine("stderr", `${prefix}${line}`);
    }
    if (job.droppedBytes > 0) {
      this.emitLine(
        "WARN",
        `${prefix}live output notice: ${job.droppedBytes} bytes omitted to keep terminal responsive`,
      );
    }
  }

  finishJob(actionId: string, result: JobFinishInput, durationMs: number): void {
    const job = this.activeJobs.get(actionId);
    const shortId = job?.shortId ?? shortActionId(actionId);
    const prefix = job ? this.jobPrefix(job) : "";

    if (job) {
      this.flushJobStreams(job, prefix);
      this.activeJobs.delete(actionId);
    }

    const parts = [`#${shortId}`, formatDuration(durationMs)];
    if (typeof result.exit_code === "number" && Number.isFinite(result.exit_code)) {
      parts.push(`exit ${result.exit_code}`);
    }
    if (result.error_code) parts.push(sanitizeTerminalLine(result.error_code));
    if (result.truncated) parts.push("truncated");

    this.emitLine(resultLabelFor(result), parts.join("  ·  "));
  }

  private jobPrefix(job: ActiveJobStream): string {
    return this.activeJobs.size > 1 ? `[#${job.shortId}] ` : "";
  }
}
