// Native proof only. Creates fresh job hosts, never operates on existing services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createWindowsContainment } from "../../dist/remote/agent-windows-containment.js";
import { windowsJobCompile } from "../../dist/remote/agent-windows-job-native.js";

const exec = promisify(execFile);
const entry = fileURLToPath(import.meta.url);
const quote = (value) => "'" + value.replaceAll("'", "''") + "'";

function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function waitForFile(path, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const contents = readOptional(path);
    if (contents !== undefined) return contents;
    await delay(100);
  }
  throw new Error("Native fixture timed out waiting for its peer");
}

function startHost(root, mode) {
  const job = "Local\\ssh-mcp-pro-" + randomUUID().replaceAll("-", "");
  const script = [
    windowsJobCompile,
    "$env:SSHAUTOMATOR_JOB_NAME=" + quote(job),
    "[SshMcpNativeJob]::EnterHost($env:SSHAUTOMATOR_JOB_NAME)",
    "$env:SSHAUTOMATOR_JOB_HOST_PID=[string]$PID",
    "Remove-Item Env:NODE_OPTIONS,Env:NODE_PATH -ErrorAction SilentlyContinue",
    "& " + [process.execPath, entry, "--probe", root, mode].map(quote).join(" "),
    "exit $LASTEXITCODE",
  ].join("\n");
  return exec(
    join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 90_000, maxBuffer: 64 * 1024, windowsHide: true },
  );
}

async function probe(root, mode) {
  const containment = createWindowsContainment();
  const current = containment.leaseIdentity();
  assert(current.session, "Native session binding required");
  if (mode === "hold") {
    writeFileSync(join(root, "previous.json"), JSON.stringify(current), { flag: "wx" });
    writeFileSync(join(root, "previous-ready"), "", { flag: "wx" });
    await waitForFile(join(root, "release"), 60_000);
    containment.assertRelease();
    return;
  }
  const previous = JSON.parse(readFileSync(join(root, "previous.json"), "utf8"));
  assert.deepEqual(previous.session, current.session);
  assert.notEqual(previous.jobName, current.jobName);
  let scans = 0;
  // This fixture checks native job ownership, NOT external-agent exclusion.
  const fixtureScan = () => {
    scans++;
  };
  if (mode === "present") {
    assert.throws(
      () => containment.assertRecoveryOwnership(previous, fixtureScan),
      /previous.*job/i,
    );
    assert.equal(scans, 0);
  } else if (mode === "absent") {
    assert.deepEqual(containment.assertRecoveryOwnership(previous, fixtureScan), current);
    assert.equal(scans, 1);
    assert.throws(
      () => containment.assertRecoveryOwnership({ ...previous, session: undefined }, fixtureScan),
      /binding/i,
    );
    assert.equal(scans, 1);
  } else {
    throw new Error("Unsupported native fixture mode");
  }
  containment.assertRelease();
  console.log("PASS: native previous job " + mode);
}

async function run() {
  const root = mkdtempSync(join(tmpdir(), "ssh-native-job-proof-"));
  const holding = startHost(root, "hold");
  // Attach a rejection handler immediately; the result is still awaited below.
  holding.catch(() => {});
  try {
    await waitForFile(join(root, "previous-ready"));
    const present = await startHost(root, "present");
    assert.match(present.stdout, /PASS: native previous job present/);
    console.log(present.stdout.trim());
    writeFileSync(join(root, "release"), "", { flag: "wx" });
    await holding;
    const absent = await startHost(root, "absent");
    assert.match(absent.stdout, /PASS: native previous job absent/);
    console.log(absent.stdout.trim());
    console.log(
      "PASS: Windows native job recovery proof (fixture scan only; no lease replacement).",
    );
  } finally {
    try {
      try {
        writeFileSync(join(root, "release"), "", { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      await holding;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

assert.equal(process.platform, "win32");
if (process.argv[2] === "--probe") {
  await probe(process.argv[3], process.argv[4]);
} else {
  assert.equal(process.argv.length, 2);
  await run();
}
