import { expect, test } from "vitest";
import { classifyAgentArguments } from "../../src/remote/agent-systemd-process-scan.js";

test("product-specific agent launch names are distinguished from ambiguous generic script names", () => {
  expect(
    classifyAgentArguments(["/usr/bin/node", "/opt/ssh-mcp-pro/dist/agent-bin.js", "run"]),
  ).toBe("known");
  expect(classifyAgentArguments(["/usr/bin/ssh-mcp-pro-agent", "run"])).toBe("known");
  expect(classifyAgentArguments(["/usr/bin/node", "/opt/other-product/agent.mjs"])).toBe(
    "ambiguous",
  );
  expect(classifyAgentArguments(["/usr/bin/node", "/opt/app/worker.mjs"])).toBe("none");
  expect(classifyAgentArguments(["agent.mjs", "ssh-mcp-pro-agent"])).toBe("known");
});
