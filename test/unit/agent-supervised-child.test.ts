import { describe, expect, test, vi } from "vitest";
import { AgentRunControl } from "../../src/remote/agent-supervised-child.js";

describe("supervised child orphan safety", () => {
  test("parent loss blocks new work immediately and closes after the in-flight action completes", () => {
    const control = new AgentRunControl();
    const close = vi.fn();
    control.attach(close, () => false);
    expect(control.begin()).toBe(true);
    control.parentDisconnected();
    expect(control.begin()).toBe(false);
    expect(close).not.toHaveBeenCalled();
    control.finish();
    expect(close).toHaveBeenCalledTimes(1);
    expect(control.draining).toBe(true);
    control.parentDisconnected();
    expect(close).toHaveBeenCalledTimes(1);
  });
  test("parent loss before socket attachment closes on attachment", () => {
    const control = new AgentRunControl();
    const close = vi.fn();
    control.parentDisconnected();
    expect(control.begin()).toBe(false);
    control.attach(close, () => false);
    expect(close).toHaveBeenCalledTimes(1);
  });
  test("orphan waits for managed work to exit, without accepting new actions", async () => {
    vi.useFakeTimers();
    const control = new AgentRunControl();
    let managed = true;
    const close = vi.fn();
    try {
      control.attach(close, () => managed);
      control.parentDisconnected();
      expect(control.begin()).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).not.toHaveBeenCalled();
      managed = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      control.dispose();
      vi.useRealTimers();
    }
  });
  test("ordinary busy drain refusal leaves normal action acceptance unchanged", () => {
    const control = new AgentRunControl();
    const close = vi.fn();
    control.attach(close, () => false);
    expect(control.begin()).toBe(true);
    expect(control.drain()).toBe(false);
    expect(control.begin()).toBe(true);
    control.finish();
    control.finish();
    expect(close).not.toHaveBeenCalled();
    expect(control.drain()).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

test("explicit shutdown blocks new work and finishes accepted work", () => {
  const control = new AgentRunControl();
  const close = vi.fn();
  control.attach(close, () => false);
  expect(control.begin()).toBe(true);
  expect(control.requestShutdown()).toBe(false);
  expect(control.begin()).toBe(false);
  expect(close).not.toHaveBeenCalled();
  control.finish();
  expect(close).toHaveBeenCalledTimes(1);
  expect(control.requestShutdown()).toBe(true);
});

test("shutdown waits for managed work and survives repeated requests", async () => {
  vi.useFakeTimers();
  const control = new AgentRunControl();
  const close = vi.fn();
  let managed = true;
  try {
    control.attach(close, () => managed);
    expect(control.requestShutdown()).toBe(false);
    expect(control.requestShutdown()).toBe(false);
    expect(control.begin()).toBe(false);
    managed = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    control.dispose();
    vi.useRealTimers();
  }
});
