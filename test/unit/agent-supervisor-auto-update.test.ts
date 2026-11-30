import { RuntimePreparationError } from "../../src/remote/agent-update-supervisor.js";
import { expect, test, vi } from "vitest";
import {
  runSupervisorService,
  checkAutomaticUpdate,
  type SupervisorService,
} from "../../src/remote/agent-supervisor-service.js";
import { RuntimeTransportExitError } from "../../src/remote/agent-runtime-exit.js";

test("automatically checks a connected runtime and continues observing after an update", async () => {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}),
    waitForExit: vi.fn(async () => null),
    stop: vi.fn(async () => "stopped"),
  };
  const update = vi.fn(async () => {
    controller.abort();
  });
  await runSupervisorService(service, controller.signal, () => {}, undefined, {
    check: update,
    intervalMs: 1,
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(service.start).toHaveBeenCalledTimes(1);
  expect(service.stop).toHaveBeenCalledTimes(1);
});
test("does not check while disconnected, and resumes checking after authenticated reconnect", async () => {
  const controller = new AbortController();
  const service: SupervisorService = {
    start: vi.fn(async () => {}).mockRejectedValueOnce(new RuntimeTransportExitError()),
    waitForExit: vi.fn(async () => null),
    stop: vi.fn(async () => "stopped"),
  };
  const update = vi.fn(async () => {
    controller.abort();
  });
  await runSupervisorService(
    service,
    controller.signal,
    () => {},
    async () => {},
    {
      check: update,
      intervalMs: 1,
    },
  );
  expect(service.start).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledTimes(1);
});

test("disabled preference and failed preparation leave the connected runtime alone", async () => {
  const signal = new AbortController().signal;
  const reference = {
    kind: "staged" as const,
    version: "1.20.0",
    sha256: "a".repeat(64),
    sourceSha: "b".repeat(40),
  };
  const read = () => ({
    schema: 1 as const,
    deviceId: "agt_fixture",
    active: { ...reference, version: "1.19.3" },
    previous: null,
    pending: null,
    failure: null,
  });
  const stage = vi.fn(async () => reference);
  const update = vi.fn(async () => {
    throw new RuntimePreparationError("verification unavailable");
  });
  const report = vi.fn();
  await checkAutomaticUpdate({ update }, read, () => false, stage, signal, report);
  expect(stage).not.toHaveBeenCalled();
  await checkAutomaticUpdate({ update }, read, () => true, stage, signal, report);
  expect(report).toHaveBeenCalledWith("Update preparation failed; current runtime retained");
  update.mockRejectedValueOnce(new Error("uncertain rollback"));
  await expect(
    checkAutomaticUpdate({ update }, read, () => true, stage, signal, report),
  ).rejects.toThrow(/uncertain rollback/);
});
