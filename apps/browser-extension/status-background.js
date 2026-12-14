// Status-only prototype. No tab, page, network, storage or command permissions.
// Runs in the trusted extension background context, never in a page.
const hostName = "io.github.oaslananka.ssh_mcp_pro";
const runtime = (globalThis.browser ?? globalThis.chrome).runtime;

function unavailable() {
  return { connected: false, browserAccess: false };
}

runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    sender?.id !== runtime.id ||
    message === null ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    Object.keys(message).length !== 1 ||
    message.type !== "localAgent.check"
  )
    return false;
  let port;
  let finished = false;
  let stage = 0;
  const finish = (connected) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    try {
      port?.disconnect();
    } catch {
      /* host already exited */
    }
    sendResponse({ connected, browserAccess: false });
  };
  const timeout = setTimeout(() => finish(false), 5000);
  try {
    port = runtime.connectNative(hostName);
    port.onMessage.addListener((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        finish(false);
        return;
      }
      if (
        stage === 0 &&
        Object.keys(value).length === 3 &&
        value.type === "bridge.ready" &&
        value.protocol === 1 &&
        value.available === false
      ) {
        stage = 1;
        port.postMessage({ type: "status", paused: true });
        return;
      }
      if (
        stage === 1 &&
        Object.keys(value).length === 4 &&
        value.type === "bridge.status" &&
        value.protocol === 1 &&
        value.available === false &&
        value.paused === true
      ) {
        finish(true);
        return;
      }
      finish(false);
    });
    port.onDisconnect.addListener(() => finish(false));
  } catch {
    finish(false);
  }
  return true;
});
