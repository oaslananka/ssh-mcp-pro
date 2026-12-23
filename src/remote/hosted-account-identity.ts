import { createHash } from "node:crypto";

export interface HostedAccountIdentity {
  provider: string;
  githubLogin?: string | undefined;
  email?: string | undefined;
  displayName: string;
}

/** Label a signed-in user must type before the hosted account can be erased. */
export function hostedAccountConfirmLabel(user: HostedAccountIdentity): string {
  if (user.provider === "github") {
    return user.githubLogin ?? user.displayName;
  }
  return user.email ?? user.displayName ?? "Google account";
}

/** Stable, non-reversible reference for audit records of erased accounts. */
export function hostedAccountReference(userId: string): string {
  return createHash("sha256").update(userId).digest("hex").slice(0, 12);
}
