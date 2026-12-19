/**
 * Single source of truth for Node.js runtime compatibility across CLI,
 * doctor diagnostics, installer scripts, and package metadata.
 */

export const MIN_NODE_VERSION = "22.24.0";
export const SUPPORTED_NODE_MAJORS = [22, 24, 26] as const;

export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
}

export interface NodeVersionEvaluation {
  ok: boolean;
  supportedMajor: boolean;
  version: string;
  parsed?: ParsedNodeVersion;
  minimumVersion: string;
  supportedMajors: readonly number[];
  reason: string;
  nextStep?: string;
}

export function parseNodeVersion(raw: string): ParsedNodeVersion | undefined {
  const cleaned = raw.trim().replace(/^v/u, "");
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(cleaned);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function isAtLeastMinNode(parsed: ParsedNodeVersion): boolean {
  if (parsed.major > 22) return true;
  if (parsed.major < 22) return false;
  if (parsed.minor > 24) return true;
  if (parsed.minor < 24) return false;
  return parsed.patch >= 0;
}

export function evaluateNodeVersion(rawVersion: string): NodeVersionEvaluation {
  const parsed = parseNodeVersion(rawVersion);
  if (!parsed) {
    return {
      ok: false,
      supportedMajor: false,
      version: rawVersion,
      minimumVersion: MIN_NODE_VERSION,
      supportedMajors: SUPPORTED_NODE_MAJORS,
      reason: `Unparseable Node.js version: ${rawVersion}`,
      nextStep: "Install Node.js 22.24.0+, 24 LTS, or 26 LTS from https://nodejs.org/en/download.",
    };
  }
  const meetsFloor = isAtLeastMinNode(parsed);
  const supportedMajor = (SUPPORTED_NODE_MAJORS as readonly number[]).includes(parsed.major);
  if (!meetsFloor) {
    return {
      ok: false,
      supportedMajor: false,
      version: rawVersion,
      parsed,
      minimumVersion: MIN_NODE_VERSION,
      supportedMajors: SUPPORTED_NODE_MAJORS,
      reason: `Node.js ${rawVersion} is below the minimum supported ${MIN_NODE_VERSION}.`,
      nextStep: "Upgrade to Node.js 22.24.0+, 24 LTS, or 26 LTS and retry.",
    };
  }
  if (!supportedMajor) {
    return {
      ok: true,
      supportedMajor: false,
      version: rawVersion,
      parsed,
      minimumVersion: MIN_NODE_VERSION,
      supportedMajors: SUPPORTED_NODE_MAJORS,
      reason: `Node.js ${rawVersion} meets >=${MIN_NODE_VERSION} but is outside the tested LTS majors (${SUPPORTED_NODE_MAJORS.join(", ")}).`,
      nextStep: "Prefer Node.js 22.24.0+, 24 LTS, or 26 LTS for tested compatibility.",
    };
  }
  return {
    ok: true,
    supportedMajor: true,
    version: rawVersion,
    parsed,
    minimumVersion: MIN_NODE_VERSION,
    supportedMajors: SUPPORTED_NODE_MAJORS,
    reason: `Node.js ${rawVersion} is supported (tested LTS major ${parsed.major}).`,
  };
}
