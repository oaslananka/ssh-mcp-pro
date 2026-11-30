import { compareAgentVersion } from "./package-version.js";

export function parseSupervisorArguments(argv: readonly string[], command: string) {
  const [deviceId, version, sha256, sourceSha, mode] = argv;
  if (
    (argv.length !== 4 && argv.length !== 5) ||
    !deviceId ||
    deviceId.length > 256 ||
    !/^[a-zA-Z0-9_-]+$/u.test(deviceId) ||
    !version ||
    compareAgentVersion(version, version) !== "same_as_server" ||
    !sha256 ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    !sourceSha ||
    !/^[a-f0-9]{40}$/u.test(sourceSha) ||
    (mode !== undefined && mode !== "--offline")
  )
    throw new Error("Usage: " + command + " DEVICE VERSION SHA256 SOURCE_SHA [--offline]");
  return {
    deviceId,
    baseline: { kind: "staged" as const, version, sha256, sourceSha },
    verification: { mode: mode === "--offline" ? ("offline" as const) : ("online" as const) },
  };
}
