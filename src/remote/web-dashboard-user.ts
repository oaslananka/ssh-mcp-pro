import {
  hostedAccountConfirmLabel,
  type HostedAccountIdentity,
} from "./hosted-account-identity.js";
import type { RemotePrincipal } from "./types.js";

type DashboardUserRecord = HostedAccountIdentity & {
  email?: string | undefined;
};

/** Signed-in dashboard identity shared by the HTML bootstrap and `/api/dashboard/me`. */
export function dashboardSessionUser(
  principal: RemotePrincipal,
  user: DashboardUserRecord | undefined,
  extras: {
    serviceOwner: boolean;
    userUsage: unknown;
    scopes?: RemotePrincipal["scopes"];
  },
) {
  return {
    id: principal.userId,
    displayName: user?.displayName ?? principal.displayName ?? principal.githubLogin,
    email: user?.email ?? principal.email,
    provider: user?.provider ?? principal.provider ?? "github",
    accountLabel: user
      ? hostedAccountConfirmLabel(user)
      : (principal.email ?? principal.displayName ?? principal.githubLogin),
    ...(extras.scopes ? { scopes: extras.scopes } : {}),
    serviceOwner: extras.serviceOwner,
    userUsage: extras.userUsage,
  };
}
