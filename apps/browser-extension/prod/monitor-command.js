/**
 * Restricted monitor command surface: pause, resume the session the person already chose,
 * stop and clear. It can never start sharing a new tab or approve an action.
 */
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
    case "monitor.resume":
      controller.resume();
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
      return { ok: false, error: "Use the toolbar popup to start sharing or approve actions" };
  }
  return monitorStatus(controller, activity, connection);
}
