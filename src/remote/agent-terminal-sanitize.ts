import { StringDecoder } from "node:string_decoder";

const PEM_HEADER = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/iu;
const PEM_FOOTER = /-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----/iu;

const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^/\s:@]{1,64}):([^/\s@]{1,128})@/giu;
const QUERY_SECRET =
  /([?&](?:token|access_token|refresh_token|api_?key|password|passwd|pwd|secret|client_secret|auth|sig|signature|session_?id|session|key)=)([^&\s#"']{1,256})/giu;
const AUTH_HEADER = /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"']{1,256})/giu;
const BEARER_TOKEN = /(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{8,256})/giu;
const COOKIE_HEADER = /(\b(?:Set-)?Cookie\s*:\s*)([^\r\n]{1,512})/giu;
const CLI_FLAG_NAMES =
  "(?:token|password|passwd|secret|api[-_]?key|private[-_]?key|auth|cookie|credential)";
const CLI_SECRET_FLAG = new RegExp(
  `((?:--?|\\/)\\w{0,16}${CLI_FLAG_NAMES}[\\w-]{0,16}[=:])("[^"\\r\\n]{0,256}"|'[^'\\r\\n]{0,256}'|[^\\s]{1,256})`,
  "giu",
);
const CLI_SPACE_FLAG = new RegExp(
  `((?:--?|\\/)\\w{0,16}${CLI_FLAG_NAMES}[\\w-]{0,16}\\s+)("[^"\\r\\n]{0,256}"|'[^'\\r\\n]{0,256}'|[^\\s]{1,256})`,
  "giu",
);
const KV_SECRET = new RegExp(
  `(\\b[\\w.-]{0,24}${CLI_FLAG_NAMES}\\s*[:=]\\s*)("[^"\\r\\n]{0,256}"|'[^'\\r\\n]{0,256}'|[^\\s,;&|]{1,256})`,
  "giu",
);
const GH_TOKEN = /\b(?:gh[pousr]_\w{16,256}|github_pat_\w{20,256})\b/gu;
const API_KEY_TOKEN = /\b(?:sk-[\w-]{16,256}|AIza[\w-]{20,256}|xox[baprs]-[\w-]{10,256})\b/gu;
const JWT_TOKEN = /\beyJ[\w-]{10,128}\.eyJ[\w-]{10,256}\.[\w-]{10,256}\b/gu;

const MAX_PENDING_LINE_CHARS = 4096;
const OVERLAP_TAIL_CHARS = 256;

function skipEscapeSequence(value: string, start: number): number {
  const len = value.length;
  const next = start + 1;
  if (next >= len) return len;
  const code = value.charCodeAt(next);
  // CSI: ESC [ ... final byte 0x40..0x7e
  if (code === 0x5b) {
    let i = next + 1;
    while (i < len) {
      const c = value.charCodeAt(i);
      i += 1;
      if (c >= 0x40 && c <= 0x7e) break;
    }
    return i;
  }
  // OSC (]) or DCS/SOS/PM/APC (P, X, ^, _): terminated by BEL (0x07) or ST (ESC \)
  if (code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
    let i = next + 1;
    while (i < len) {
      const c = value.charCodeAt(i);
      if (c === 0x07) return i + 1;
      if (c === 0x1b && i + 1 < len && value.charCodeAt(i + 1) === 0x5c) return i + 2;
      i += 1;
    }
    return len;
  }
  // Standard 2-byte escape sequence (e.g. ESC 7, ESC 8, ESC c, ESC M)
  if (code >= 0x30 && code <= 0x7e) return next + 1;
  return next;
}

/** Remove untrusted ANSI/OSC/CSI/control sequences without control-char regexes. */
export function stripUntrustedTerminalSequences(value: string): string {
  let out = "";
  let i = 0;
  const len = value.length;
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code === 0x1b) {
      i = skipEscapeSequence(value, i);
      continue;
    }
    const isSafeControl = code === 0x09 || code === 0x0a || code === 0x0d;
    const isUnsafeControl = (code < 0x20 && !isSafeControl) || (code >= 0x7f && code <= 0x9f);
    if (!isUnsafeControl) {
      out += value.charAt(i);
    }
    i += 1;
  }
  return out;
}

/** Collapse carriage-return progress rewrites within one line without altering earlier lines. */
function normalizeProgressCarriageReturns(line: string): string {
  let end = line.length;
  while (end > 0 && line.charCodeAt(end - 1) === 0x0d) {
    end -= 1;
  }
  const trimmed = line.slice(0, end);
  const parts = trimmed.split("\r");
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = parts.at(i) ?? "";
    if (candidate.length > 0) return candidate;
  }
  return "";
}

function maskPemInline(value: string): string {
  const headerMatch = PEM_HEADER.exec(value);
  if (!headerMatch) return value;
  const start = headerMatch.index;
  const footerMatch = PEM_FOOTER.exec(value.slice(start));
  if (!footerMatch) {
    return value.slice(0, start) + "[REDACTED PRIVATE KEY]";
  }
  const end = start + footerMatch.index + footerMatch[0].length;
  return value.slice(0, start) + "[REDACTED PRIVATE KEY]" + value.slice(end);
}

/** Mask credentials, tokens, cookies, private keys, and secret flags while preserving normal text. */
export function maskTerminalSecrets(value: string): string {
  return maskPemInline(value)
    .replaceAll(URL_CREDENTIALS, "$1:[REDACTED]@")
    .replaceAll(QUERY_SECRET, "$1[REDACTED]")
    .replaceAll(AUTH_HEADER, "$1[REDACTED]")
    .replaceAll(COOKIE_HEADER, "$1[REDACTED]")
    .replaceAll(CLI_SECRET_FLAG, "$1[REDACTED]")
    .replaceAll(CLI_SPACE_FLAG, "$1[REDACTED]")
    .replaceAll(KV_SECRET, "$1[REDACTED]")
    .replaceAll(BEARER_TOKEN, "$1[REDACTED]")
    .replaceAll(GH_TOKEN, "[REDACTED]")
    .replaceAll(API_KEY_TOKEN, "[REDACTED]")
    .replaceAll(JWT_TOKEN, "[REDACTED]");
}

/** Sanitize a single display line (command or output) for local terminal rendering. */
export function sanitizeTerminalLine(value: string): string {
  const clean = stripUntrustedTerminalSequences(value);
  return maskTerminalSecrets(normalizeProgressCarriageReturns(clean));
}

/**
 * Stateful per-stream decoder and redactor.
 *
 * Emits complete lines immediately upon newline arrival, reassembles secrets
 * split across arbitrary chunks within a line (and across bounded segments of
 * ultra-long newline-less streams), and suppresses multi-line PEM private keys.
 */
export class StreamingSecretRedactor {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private inPrivateKeyBlock = false;
  private privateKeyNoticed = false;

  write(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (!text) return [];
    this.pending += text;
    return this.drain(false);
  }

  flush(): string[] {
    const tail = this.decoder.end();
    if (tail) this.pending += tail;
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const lines: string[] = [];
    let newlineIndex = this.pending.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.pending.slice(0, newlineIndex);
      this.pending = this.pending.slice(newlineIndex + 1);
      const emitted = this.processLine(rawLine);
      if (emitted !== null) lines.push(emitted);
      newlineIndex = this.pending.indexOf("\n");
    }

    if (!final && this.pending.length > MAX_PENDING_LINE_CHARS) {
      const splitAt = this.pending.length - OVERLAP_TAIL_CHARS;
      const head = this.pending.slice(0, splitAt);
      this.pending = this.pending.slice(splitAt);
      const emitted = this.processLine(head);
      if (emitted !== null) lines.push(emitted);
    }

    if (final && this.pending.length > 0) {
      const tail = this.pending;
      this.pending = "";
      const emitted = this.processLine(tail);
      if (emitted !== null) lines.push(emitted);
    }

    return lines;
  }

  private processLine(rawLine: string): string | null {
    const clean = normalizeProgressCarriageReturns(stripUntrustedTerminalSequences(rawLine));
    if (this.inPrivateKeyBlock) {
      if (PEM_FOOTER.test(clean)) {
        this.inPrivateKeyBlock = false;
        this.privateKeyNoticed = false;
      }
      return null;
    }
    if (PEM_HEADER.test(clean)) {
      const endsOnSameLine = PEM_FOOTER.test(clean);
      if (!endsOnSameLine) {
        this.inPrivateKeyBlock = true;
      }
      if (!this.privateKeyNoticed) {
        this.privateKeyNoticed = !endsOnSameLine;
        return maskTerminalSecrets(clean);
      }
      return null;
    }
    return maskTerminalSecrets(clean);
  }
}
