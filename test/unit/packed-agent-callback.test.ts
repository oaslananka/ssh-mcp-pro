import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test, vi } from "vitest";
import { postFixtureEnrollment } from "../helpers/packed-agent-callback.js";

describe("packed agent approval callback", () => {
  test.each([
    null,
    "",
    "0",
    "65536",
    "1.5",
    " 80",
    "80/path",
    "80@localhost",
    "80\n",
    "0x50",
    "000080",
    "８０",
    "𝟠𝟘",
    "\ud800",
  ])("rejects an invalid port %s before opening a connection", async (port) => {
    await expect(postFixtureEnrollment(port, "http://127.0.0.1:1234", {})).rejects.toThrow(
      "Invalid loopback callback port",
    );
  });

  test("uses the dashboard handoff deadline and does not follow a redirect", async () => {
    const received: Array<{ method?: string; url?: string; origin?: string; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        received.push({ method: req.method, url: req.url, origin: req.headers.origin, body });
        res.writeHead(307, { Location: "/unexpected" }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const deadline = vi.spyOn(AbortSignal, "timeout");
    try {
      const port = String((server.address() as AddressInfo).port);
      const origin = "http://127.0.0.1:1234";
      const payload = { state: "fixture-state", token: "fixture-token" };
      expect(await postFixtureEnrollment(port, origin, payload)).toBe(307);
      expect(deadline).toHaveBeenCalledWith(30_000);
      expect(received).toEqual([
        { method: "POST", url: "/enroll", origin, body: JSON.stringify(payload) },
      ]);
    } finally {
      deadline.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("aborts an unresponsive callback without retrying", async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    let requests = 0;
    const server = createServer((_req, _res) => {
      requests++;
      controller.abort();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = String((server.address() as AddressInfo).port);
      await expect(postFixtureEnrollment(port, "http://127.0.0.1:1234", {})).rejects.toMatchObject({
        code: "ABORT_ERR",
      });
      expect(requests).toBe(1);
    } finally {
      deadline.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
