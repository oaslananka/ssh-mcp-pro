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
