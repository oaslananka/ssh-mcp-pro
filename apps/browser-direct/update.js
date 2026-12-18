// Heartbeat traffic alone can keep a Chromium worker alive indefinitely.
// Reload only for a browser-confirmed update, never for a remote message.
export function monitorStoreUpdates(api, busy, now = Date.now) {
  let pending = false;
  let checking = false;
  let tasks = 0;
  let quietAfter = 0;
  async function check() {
    if (!pending || checking || tasks || busy() || now() < quietAfter) return;
    checking = true;
    try {
      const { pairing } = await api.storage.session.get("pairing");
      if (pairing?.until > now()) return;
      const windows = await api.runtime.getContexts({
        contextTypes: ["POPUP", "SIDE_PANEL", "TAB"],
      });
      if (windows.length || tasks || busy() || now() < quietAfter) return;
      pending = false;
      api.runtime.reload();
    } catch {
      // Leave the browser's normal restart path available on unsupported platforms.
    } finally {
      checking = false;
    }
  }
  if (api.runtime.getContexts && api.runtime.reload && api.runtime.onUpdateAvailable) {
    api.runtime.onUpdateAvailable.addListener(() => {
      pending = true;
      quietAfter = now() + 60_000;
    });
    api.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === "connection") void check();
    });
  }
  return {
    begin() {
      tasks++;
    },
    end() {
      tasks--;
      quietAfter = now() + 60_000;
    },
  };
}
