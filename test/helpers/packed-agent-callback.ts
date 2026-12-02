import { request } from "node:http";
import { LOCAL_ENROLLMENT_HANDOFF_TIMEOUT_MS } from "../../src/remote/dashboard-enrollment-feedback-script.js";

/** Fixture only: send the approval to a numeric port on IPv4 loopback.
 * The callback never accepts a URL, hostname, path or redirect target.
 */
export async function postFixtureEnrollment(
  rawPort: string | null,
  origin: string,
  payload: object,
): Promise<number> {
  if (!rawPort || rawPort.length > 5) {
    throw new Error("Invalid loopback callback port");
  }
  let port = 0;
  for (const character of rawPort) {
    const digit = (character.codePointAt(0) ?? -1) - 48;
    if (digit < 0 || digit > 9) throw new Error("Invalid loopback callback port");
    port = port * 10 + digit;
  }
  if (port < 1 || port > 65535) {
    throw new Error("Invalid loopback callback port");
  }
  const body = JSON.stringify(payload);
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/enroll",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Origin: origin,
        },
        signal: AbortSignal.timeout(LOCAL_ENROLLMENT_HANDOFF_TIMEOUT_MS),
      },
      (response) => {
        response.on("error", reject);
        response.on("end", () => resolve(response.statusCode ?? 0));
        response.resume();
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
