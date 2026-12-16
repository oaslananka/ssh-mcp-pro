/** Restricted monitor command surface: no share, resume or approval. */
function monitorStatus(controller, activity, connection) {
  const state = controller.getState();
  if (!state.active) activity.clear();
  return {
    ok: true,
    ...connection,
    active: state.active,
    paused: state.paused,
    session: state.session ? { origin: state.session.origin, mode: state.session.mode } : null,
    approvalPending: Boolean(state.pendingApproval),
    activity: activity.list(),
  };
}

export function handleMonitorCommand(
  message,
  { controller, activity, connection, syncSharingState, applySessionToggle },
) {
  switch (message?.type) {
    case "monitor.status":
      break;
    case "monitor.pause":
      controller.pause();
      syncSharingState();
      break;
    case "monitor.stop":
      applySessionToggle("session.stop");
      syncSharingState();
      break;
    case "monitor.clear":
      activity.clear();
      break;
    default:
      return { ok: false, error: "Use the toolbar popup to start, resume or approve sharing" };
  }
  return monitorStatus(controller, activity, connection);
}
