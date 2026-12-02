import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { parseAgentPolicy } from "./schemas.js";
import { validateAgentWebSocketDestination } from "./agent-websocket-transport.js";

const enrollmentSchema = z.object({
  agentId: z.string().min(1).max(256),
  server: z.string().min(1).max(2048),
  websocketUrl: z.string().min(1).max(2048),
  publicKeyPem: z.string().min(1).max(4096),
  privateKeyPem: z.string().min(1).max(4096),
  controlPlanePublicKeyPem: z.string().min(1).max(4096),
  alias: z.string().min(1).max(256),
  enrolledAt: z.iso.datetime(),
  policy: z.unknown(),
});

function readBoundedConfig(path: string): unknown {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)
      throw new Error("Invalid configuration file");
    const bytes = Buffer.alloc(info.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== info.size) throw new Error("Configuration changed");
    return JSON.parse(bytes.subarray(0, count).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Called only after the local private-path checks. Policy can change independently
 * of the enrolled device, transport destination, and signing identities. */
export function readSupervisorEnrollment(path: string, deviceId?: string) {
  let config: z.infer<typeof enrollmentSchema>;
  try {
    config = enrollmentSchema.parse(readBoundedConfig(path));
    parseAgentPolicy(config.policy);
  } catch {
    throw new Error("Invalid supervisor enrollment configuration");
  }
  if (deviceId !== undefined && config.agentId !== deviceId)
    throw new Error("Supervisor enrollment belongs to another device");
  try {
    const privateKey = createPrivateKey(config.privateKeyPem);
    const publicKey = createPublicKey(config.publicKeyPem);
    const controlPlaneKey = createPublicKey(config.controlPlanePublicKeyPem);
    if (
      [privateKey, publicKey, controlPlaneKey].some((key) => key.asymmetricKeyType !== "ed25519") ||
      !createPublicKey(privateKey).equals(publicKey)
    )
      throw new Error("Invalid key pair");
    const destination = validateAgentWebSocketDestination(config.server, config.websocketUrl);
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          config.agentId,
          new URL(config.server).href,
          destination,
          publicKey.export({ type: "spki", format: "der" }).toString("base64"),
          controlPlaneKey.export({ type: "spki", format: "der" }).toString("base64"),
        ]),
      )
      .digest("hex");
    return {
      deviceId: config.agentId,
      controlPlanePublicKeyPem: config.controlPlanePublicKeyPem,
      fingerprint,
    };
  } catch {
    throw new Error("Invalid supervisor enrollment signing identity or destination");
  }
}
