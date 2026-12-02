import { describe, expect, test } from "vitest";
import {
  createAgentPolicy,
  isContainerAllowed,
  isPathAllowed,
  isServiceAllowed,
  mergeCustomPolicy,
} from "../../src/remote/policy.js";

describe("remote agent policy", () => {
  test("read-only profile exposes read capabilities without mutation capabilities", () => {
    const policy = createAgentPolicy("read-only");

    expect(policy.capabilities["hosts.read"]).toBe(true);
    expect(policy.capabilities["system.read"]).toBe(true);
    expect(policy.capabilities["shell.exec"]).toBe(false);
    expect(policy.capabilities["sudo.exec"]).toBe(false);
  });

  test("full-admin profile enables explicit admin capabilities", () => {
    const policy = createAgentPolicy("full-admin");

    expect(policy.capabilities["shell.exec"]).toBe(true);
    expect(policy.capabilities["sudo.exec"]).toBe(true);
    expect(policy.capabilities["agent.admin"]).toBe(true);
    expect(isServiceAllowed(policy, "sshd")).toBe(true);
    expect(isContainerAllowed(policy, "app")).toBe(true);
  });

  test("full-admin can access normal Windows and Unix files using the agent OS account", () => {
    const policy = createAgentPolicy("full-admin");
    expect(isPathAllowed(policy, "/home/user/workspace/project/readme.md")).toBe(true);
    expect(isPathAllowed(policy, "/etc/hosts")).toBe(true);
    expect(isPathAllowed(policy, "C:\\Users\\Owner\\Documents\\project.txt")).toBe(true);
    expect(isPathAllowed(policy, "\\\\server\\share\\project.txt")).toBe(true);
    expect(isPathAllowed(policy, "/tmp/file.log")).toBe(true);
    expect(isPathAllowed(policy, "relative/file.txt")).toBe(false);
    expect(isPathAllowed(policy, "C:relative.txt")).toBe(false);
  });

  test("explicit custom deny paths still take priority over broad allow paths", () => {
    const policy = mergeCustomPolicy({
      profile: "full-admin",
      allowPaths: ["*"],
      denyPaths: ["/home/user/secrets", "C:\\Private"],
    });
    expect(isPathAllowed(policy, "/home/user/project.txt")).toBe(true);
    expect(isPathAllowed(policy, "/home/user/secrets/token.txt")).toBe(false);
    expect(isPathAllowed(policy, "C:\\Private\\token.txt")).toBe(false);
  });

  test("denies root and system prefixes while preserving scoped writable paths", () => {
    const policy = createAgentPolicy("operations");

    expect(isPathAllowed(policy, "/")).toBe(false);
    expect(isPathAllowed(policy, "/etc/passwd")).toBe(false);
    expect(isPathAllowed(policy, "/tmp/../etc/passwd")).toBe(false);
    expect(isPathAllowed(policy, "/tmp/agent.log")).toBe(true);
    expect(isPathAllowed(policy, "/tmp/./agent.log")).toBe(true);
    expect(isPathAllowed(policy, "/var/tmp/agent.log")).toBe(true);
    expect(isPathAllowed(policy, "/home/user/.ssh/id_ed25519")).toBe(false);
  });

  test("root-only allow and deny rules distinguish the root from its descendants", () => {
    const rootOnly = mergeCustomPolicy({ allowPaths: ["/"], denyPaths: [] });
    expect(isPathAllowed(rootOnly, "/")).toBe(true);
    expect(isPathAllowed(rootOnly, "/tmp")).toBe(false);
    expect(isPathAllowed(rootOnly, "/tmp/..")).toBe(true);

    const denyRoot = mergeCustomPolicy({ allowPaths: ["*"], denyPaths: ["/"] });
    expect(isPathAllowed(denyRoot, "/")).toBe(false);
    expect(isPathAllowed(denyRoot, "/tmp")).toBe(true);
    expect(isPathAllowed(denyRoot, "relative.txt")).toBe(false);
  });

  test("POSIX root-only allow rules do not grant access to Windows network shares", () => {
    const policy = mergeCustomPolicy({ allowPaths: ["/"], denyPaths: [] });
    expect(isPathAllowed(policy, "/")).toBe(true);
    expect(isPathAllowed(policy, "//fixture-server/fixture-share/example.txt")).toBe(false);
  });

  test("POSIX root-only deny rules preserve independently allowed Windows network shares", () => {
    const policy = mergeCustomPolicy({
      allowPaths: ["//fixture-server/fixture-share"],
      denyPaths: ["/"],
    });
    expect(isPathAllowed(policy, "/")).toBe(false);
    expect(isPathAllowed(policy, "//fixture-server/fixture-share/example.txt")).toBe(true);
  });

  test("explicit path prefixes match the directory itself without matching adjacent names", () => {
    const policy = mergeCustomPolicy({
      allowPaths: ["/srv/app"],
      denyPaths: ["/srv/app/private"],
    });
    expect(isPathAllowed(policy, "/srv/app")).toBe(true);
    expect(isPathAllowed(policy, "/srv/app/private")).toBe(false);
    expect(isPathAllowed(policy, "/srv/app/private-backup")).toBe(true);
    expect(isPathAllowed(policy, "/srv/application")).toBe(false);
  });

  test("normalizes Windows drive paths case-insensitively while preserving deny prefixes", () => {
    const policy = mergeCustomPolicy({
      allowPaths: ["C:\\Agent\\Data"],
      denyPaths: ["C:\\Agent\\Data\\Private"],
    });

    expect(isPathAllowed(policy, "c:/agent/data/logs/service.log")).toBe(true);
    expect(isPathAllowed(policy, "C:\\AGENT\\DATA\\logs\\service.log")).toBe(true);
    expect(isPathAllowed(policy, "c:/agent/data/private/secret.txt")).toBe(false);
    expect(isPathAllowed(policy, "c:/agent/database.txt")).toBe(false);
  });

  test("normalizes Windows extended-length and UNC paths without crossing shares", () => {
    const policy = mergeCustomPolicy({
      allowPaths: ["\\\\?\\C:\\Agent\\Data", "\\\\Server\\Share\\Ops"],
      denyPaths: ["\\\\?\\C:\\Agent\\Data\\Private"],
    });

    expect(isPathAllowed(policy, "C:\\agent\\data\\logs\\service.log")).toBe(true);
    expect(isPathAllowed(policy, "\\\\?\\C:\\AGENT\\DATA\\logs\\service.log")).toBe(true);
    expect(isPathAllowed(policy, "\\\\server\\share\\ops\\logs\\service.log")).toBe(true);
    expect(isPathAllowed(policy, "\\\\server\\share-two\\ops\\service.log")).toBe(false);
    expect(isPathAllowed(policy, "C:\\agent\\data\\private\\secret.txt")).toBe(false);
  });

  test("keeps POSIX path matching case-sensitive", () => {
    const policy = mergeCustomPolicy({ allowPaths: ["/srv/App"], denyPaths: [] });

    expect(isPathAllowed(policy, "/srv/App/config.json")).toBe(true);
    expect(isPathAllowed(policy, "/srv/app/config.json")).toBe(false);
  });

  test("custom policy merges explicit capability and path overrides", () => {
    const policy = mergeCustomPolicy({
      capabilities: { "files.write": true },
      allowPaths: ["/srv/app"],
      denyPaths: ["/srv/app/private"],
    });

    expect(policy.capabilities["files.write"]).toBe(true);
    expect(isPathAllowed(policy, "/srv/app/config.json")).toBe(true);
    expect(isPathAllowed(policy, "/srv/app/private/key")).toBe(false);
  });

  test("operations profile denies service and container mutation until allowlisted", () => {
    const policy = createAgentPolicy("operations");

    expect(isServiceAllowed(policy, "sshd")).toBe(false);
    expect(isContainerAllowed(policy, "web")).toBe(false);

    const scoped = mergeCustomPolicy({
      profile: "operations",
      allowServices: ["sshd"],
      allowContainers: ["web"],
    });

    expect(isServiceAllowed(scoped, "sshd")).toBe(true);
    expect(isServiceAllowed(scoped, "postgresql")).toBe(false);
    expect(isContainerAllowed(scoped, "web")).toBe(true);
    expect(isContainerAllowed(scoped, "db")).toBe(false);
  });
});
