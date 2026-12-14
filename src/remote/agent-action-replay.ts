import type { ActionRequestEnvelope } from "./types.js";
import type { AgentActivityLog } from "./agent-activity-log.js";

/** Reject replayed, expired, or stale-policy actions before execution. */
export function acceptAgentAction(
  action: ActionRequestEnvelope,
  config: { policy: { version: number } },
  activity: Pick<AgentActivityLog, "event">,
  seenActions: Map<string, number>,
): boolean {
  if (seenActions.has(action.action_id)) {
    activity.event("warn", "action_replay", "Duplicate action ignored.");
    return false;
  }
  if (new Date(action.deadline).getTime() < Date.now()) {
    activity.event("warn", "action_expired", "Expired action ignored.");
    return false;
  }
  if (action.policy_version !== config.policy.version) {
    activity.event("warn", "policy_mismatch", "Action policy version mismatch.");
    return false;
  }
  return true;
}

export function rememberAgentAction(
  seenActions: Map<string, number>,
  actionId: string,
  deadline: string,
): boolean {
  const now = Date.now();
  for (const [seenActionId, expiresAt] of seenActions.entries()) {
    if (expiresAt <= now) {
      seenActions.delete(seenActionId);
    }
  }
  if (seenActions.has(actionId)) {
    return false;
  }
  seenActions.set(actionId, new Date(deadline).getTime());
  while (seenActions.size > 10_000) {
    const oldest = seenActions.keys().next().value;
    if (!oldest) {
      break;
    }
    seenActions.delete(oldest);
  }
  return true;
}
