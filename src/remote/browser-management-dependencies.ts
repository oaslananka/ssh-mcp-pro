import type { RemoteStore } from "./store.js";
import type { AuditEvent, RemotePrincipal, RemoteAgentRecord, RemoteConfig } from "./types.js";

export interface BrowserManagementDependencies {
  store: RemoteStore;
  config: RemoteConfig;
  browserSigningKey?: string;
  audit: (event: Omit<AuditEvent, "id" | "createdAt">) => void;
  revokeAgent: (principal: RemotePrincipal, agent: RemoteAgentRecord) => RemoteAgentRecord;
}
