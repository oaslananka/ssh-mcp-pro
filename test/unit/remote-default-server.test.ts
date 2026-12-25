import { describe, expect, test } from "vitest";
import { remoteEnrollArguments } from "../../src/remote/agent-cli-help.js";

describe("first run of the remote command", () => {
  test("enrolls with the hosted server when none is given", () => {
    expect(remoteEnrollArguments([])).toEqual([
      "--browser",
      "--server",
      "https://ssh-mcp-pro.oaslananka.dev",
    ]);
  });

  test("keeps a server chosen by the user", () => {
    expect(remoteEnrollArguments(["--server", "https://own.example", "--alias", "nas"])).toEqual([
      "--browser",
      "--server",
      "https://own.example",
      "--alias",
      "nas",
    ]);
  });
});
