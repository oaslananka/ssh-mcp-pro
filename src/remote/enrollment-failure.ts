/**
 * Why a computer could not finish its setup. The agent answers its approval page
 * with one of these codes, never with an error message or a path, and the
 * service counts them without an account or device.
 */
export const ENROLLMENT_FAILURE_REASONS = [
  "folder_permissions",
  "folder_timeout",
  "folder_create",
  "service_unreachable",
  "service_refused",
  "approval_expired",
  "agent_unreachable",
  "agent_timeout",
  "browser_blocked",
  "unknown",
] as const;

export type EnrollmentFailureReason = (typeof ENROLLMENT_FAILURE_REASONS)[number];

export const ENROLLMENT_FAILURE_PREFIX = "enrollment-failed:";

// Fixed local diagnostics. Server response bodies, request details, paths and
// native stderr may contain sensitive data and are never repeated.
const LOCAL_FAILURES = new Map<string, EnrollmentFailureReason>([
  ["Windows enrollment directory creation timed out", "folder_timeout"],
  ["Windows private ACL verification timed out", "folder_timeout"],
  ["Could not create a private Windows enrollment directory", "folder_create"],
  ["Enrollment requires an existing, non-redirected parent directory", "folder_create"],
  ["Windows system directory unavailable", "folder_create"],
  ["Windows supervisor path must have a private owner-controlled ACL", "folder_permissions"],
  ["Redirected supervisor path", "folder_permissions"],
  ["Supervisor path must be a real file", "folder_permissions"],
  ["Supervisor path must be a real directory", "folder_permissions"],
]);

/** A message that may be shown in the terminal of the computer being set up. */
export function safeLocalEnrollmentFailure(error: unknown): string {
  if (error instanceof Error && LOCAL_FAILURES.has(error.message)) return error.message;
  return "Check local storage and server connectivity";
}

const STORAGE_ERROR_CODES = new Set(["EACCES", "EPERM", "ENOSPC", "EROFS", "ENOTDIR"]);

export function enrollmentFailureReason(error: unknown): EnrollmentFailureReason {
  if (!(error instanceof Error)) return "unknown";
  const local = LOCAL_FAILURES.get(error.message);
  if (local) return local;
  if ("code" in error && STORAGE_ERROR_CODES.has(String(error.code))) return "folder_create";
  if (error.message.startsWith("HTTP 401")) return "approval_expired";
  if (error.message.startsWith("HTTP ")) return "service_refused";
  // Node reports DNS, TLS, proxy and connection problems this way.
  if (error instanceof TypeError && error.message === "fetch failed") return "service_unreachable";
  return "unknown";
}

export function isEnrollmentFailureReason(value: unknown): value is EnrollmentFailureReason {
  return (ENROLLMENT_FAILURE_REASONS as readonly unknown[]).includes(value);
}
