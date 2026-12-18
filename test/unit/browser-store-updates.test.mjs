import { expect, test, vi } from "vitest";
import { monitorStoreUpdates } from "../../apps/browser-direct/update.js";

function fixture() {
  let time = 0;
  let busy = false;
  let announce, alarm;
  const reload = vi.fn();
  const contexts = vi.fn().mockResolvedValue([]);
  const session = vi.fn().mockResolvedValue({});
  const state = monitorStoreUpdates(
    {
      runtime: {
        reload,
        getContexts: contexts,
        onUpdateAvailable: {
          addListener(fn) {
            announce = fn;
          },
        },
      },
      alarms: {
        onAlarm: {
          addListener(fn) {
            alarm = fn;
          },
        },
      },
      storage: { session: { get: session } },
    },
    () => busy,
    () => time,
  );
  return {
    state,
    reload,
    contexts,
    session,
    announce,
    setBusy(v) {
      busy = v;
    },
    async tick(ms = 60000) {
      time += ms;
      alarm({ name: "connection" });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("only a store notification permits reload, once, after work finishes", async () => {
  const f = fixture();
  await f.tick();
  expect(f.reload).not.toHaveBeenCalled();
  f.announce();
  f.state.begin();
  f.state.begin();
  await f.tick();
  f.state.end();
  await f.tick();
  f.state.end();
  await f.tick(59999);
  expect(f.reload).not.toHaveBeenCalled();
  await f.tick(1);
  await f.tick();
  expect(f.reload).toHaveBeenCalledTimes(1);
});

test("defers while sharing, pairing, using a popup or starting another action", async () => {
  const f = fixture();
  f.announce();
  f.setBusy(true);
  await f.tick();
  f.setBusy(false);
  f.session.mockResolvedValueOnce({ pairing: { until: 999999 } });
  await f.tick();
  f.contexts.mockResolvedValueOnce([{}]);
  await f.tick();
  f.contexts.mockImplementationOnce(async () => {
    f.state.begin();
    return [];
  });
  await f.tick();
  expect(f.reload).not.toHaveBeenCalled();
  f.state.end();
  await f.tick();
  expect(f.reload).toHaveBeenCalledTimes(1);
});
