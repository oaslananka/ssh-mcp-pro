import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSiteReview } from "../../apps/browser-direct/site-review.js";

const origin = "https://example.test";
function fixture(ms = 120000) {
  const notify = vi.fn(async () => {});
  const send = vi.fn();
  const review = createSiteReview(notify, send);
  const action = {
    action_id: "first",
    connection_id: "con_abcd123456",
    site_client: "Example app",
    nonce: "test-challenge",
    args: { url: origin + "/private-path" },
    deadline: new Date(Date.now() + ms).toISOString(),
  };
  return { notify, send, review, action };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test.each([900, 45000, 120000])("only waits until the earlier deadline (%i ms)", async (ms) => {
  const { notify, send, review, action } = fixture(ms);
  const result = review.request(origin, action);
  const remaining = Math.min(ms, 45000);
  expect(review.current()).toEqual({
    id: "first",
    origin,
    client: "Example app",
    connection: "123456",
    expires: Date.now() + remaining,
  });
  vi.advanceTimersByTime(remaining - 1);
  expect(review.current()).toBeDefined();
  vi.advanceTimersByTime(1);
  await expect(result).resolves.toBe(false);
  expect(review.respond("first", true)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith(false);
});

test("rejects mismatched decisions and ignores duplicate approval", async () => {
  const { send, review, action } = fixture();
  const before = review.round();
  const result = review.request(origin, action);
  expect(review.round()).toBeNull();
  expect(review.request(origin, { ...action, action_id: "other" })).toBe(false);
  expect(review.respond("other", true)).toBe(false);
  expect(review.respond("first", true)).toBe(true);
  expect(review.respond("first", true)).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: "browser.site.check",
    action_id: "first",
    nonce: action.nonce,
  });
  review.finish({ ...action, nonce: "old", allowed: true });
  review.finish({ ...action, action_id: "other", allowed: true });
  expect(review.round()).toBeNull();
  review.finish({ ...action, allowed: true });
  await expect(result).resolves.toBe(true);
  expect(review.round()).not.toBe(before);
  expect(vi.getTimerCount()).toBe(0);
});

test("dismiss and disconnect cancel even when the user just approved", async () => {
  const { review, action, send } = fixture();
  const first = review.request(origin, action);
  review.respond("first", false);
  await expect(first).resolves.toBe(false);
  expect(send).not.toHaveBeenCalled();
  const second = review.request(origin, { ...action, action_id: "second" });
  expect(review.respond("first", true)).toBe(false);
  review.respond("second", true);
  review.cancel();
  review.finish({ ...action, action_id: "second", allowed: true });
  await expect(second).resolves.toBe(false);
  expect(review.current()).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
