import type { RemotePrincipal, RemoteAgentRecord } from "./types.js";
import type { RemoteStore } from "./store.js";
import { paired } from "./browser-profiles.js";
type Handler = {
  describeAgent: (agent: RemoteAgentRecord) => Record<string, unknown>;
  isAgentOnline: (id: string) => boolean;
};
export function dashboardDevices(
  store: RemoteStore,
  agentHandler: Handler,
  principal: RemotePrincipal,
) {
  const agents = store.listAgents(principal.userId);
  const connections = store.listUserOAuthConnections(principal.userId);
  return agents.map((agent) => {
    const sanitized = agentHandler.describeAgent(agent);
    const profile = paired(agent.id)
      ? store.browserProfiles.get(principal.userId, agent.id)
      : undefined;
    const isOnline = agentHandler.isAgentOnline(agent.id);
    return {
      ...sanitized,
      ...(profile ? { browserProfile: profile } : {}),
      isLiveConnected: isOnline,
      aiConnections: connections
        .filter(
          (connection) => connection.status === "active" && connection.deviceIds.includes(agent.id),
        )
        .map((connection) => ({
          id: connection.id,
          name: connection.clientName,
          ...(profile?.computerId && connection.deviceIds.includes(profile.computerId)
            ? {
                defaultBrowser:
                  store.browserProfiles.preferred(
                    connection.id,
                    profile.computerId,
                    profile.family,
                  ) === agent.id,
              }
            : {}),
        })),
      // Live apps with their own device list that leave this device out.
      unsharedConnections:
        agent.status === "revoked"
          ? []
          : connections
              .filter(
                (connection) =>
                  connection.status === "active" &&
                  connection.renewableGrants > 0 &&
                  !connection.profileId &&
                  !connection.allDevices &&
                  connection.deviceIds.length < 100 &&
                  !connection.deviceIds.includes(agent.id),
              )
              .map((connection) => ({ id: connection.id, name: connection.clientName })),
      status: isOnline ? "online" : sanitized.status,
    };
  });
}
export function describeGrantedAgents(
  store: RemoteStore,
  agentHandler: Handler,
  principal: RemotePrincipal,
  visible: RemoteAgentRecord[],
) {
  return {
    agents: visible.map((agent) => {
      const description = agentHandler.describeAgent(agent);
      if (!paired(agent.id)) return description;
      const { family, computerId } = store.browserProfiles.get(principal.userId, agent.id);
      const computer = visible.find((item) => item.id === computerId);
      return {
        ...description,
        browser_family: family,
        ...(computer
          ? {
              linked_computer: computer.alias,
              default_for_connection:
                !!principal.connectionId &&
                store.browserProfiles.preferred(principal.connectionId, computer.id, family) ===
                  agent.id,
            }
          : {}),
      };
    }),
  };
}
