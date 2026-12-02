import { beforeEach, describe, expect, test, vi } from "vitest";
import { stopFixtureChildren, waitForFixture } from "../helpers/packed-agent-lifecycle.js";

const timers = vi.hoisted(() => ({ sleep: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: timers.sleep }));

beforeEach(() => {
  timers.sleep.mockReset();
  timers.sleep.mockResolvedValue(undefined);
});

describe("packed fixture lifecycle", () => {
  test("polls synchronous output in order and stops as soon as it is ready", async () => {
    const read = vi.fn().mockReturnValueOnce("pending").mockReturnValue("ready");
    expect(await waitForFixture(read, (value) => value === "ready", "readiness")).toBe("ready");
    expect(read).toHaveBeenCalledTimes(2);
    expect(timers.sleep.mock.calls).toEqual([[100]]);
  });

  test("bounds unsuccessful asynchronous reads to the existing 200 attempts", async () => {
    const read = vi.fn().mockResolvedValue(false);
    await expect(waitForFixture(read, Boolean, "offline")).rejects.toThrow(
      "Fixture acceptance deadline exceeded: offline",
    );
    expect(read).toHaveBeenCalledTimes(200);
    expect(timers.sleep.mock.calls).toEqual(Array.from({ length: 200 }, () => [100]));
  });

  test("does not retry a failed read", async () => {
    const failure = new Error("fixture read failed");
    const read = vi.fn().mockRejectedValue(failure);
    await expect(waitForFixture(read, Boolean, "readiness")).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
    expect(timers.sleep).not.toHaveBeenCalled();
  });

  test("finishes each child stop before starting the next", async () => {
    const events: string[] = [];
    const stop = async (child: string) => {
      events.push("start " + child);
      await Promise.resolve();
      events.push("end " + child);
    };
    await stopFixtureChildren(["first", "second"], stop);
    expect(events).toEqual(["start first", "end first", "start second", "end second"]);
  });

  test("propagates a failed stop without starting another", async () => {
    const failure = new Error("fixture stop failed");
    const stop = vi.fn().mockRejectedValue(failure);
    await expect(stopFixtureChildren(["first", "second"], stop)).rejects.toBe(failure);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith("first");
  });
});
