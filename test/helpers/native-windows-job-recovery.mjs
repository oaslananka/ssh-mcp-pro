// Native proof only. Creates fresh job hosts, never operates on existing services.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createWindowsContainment } from "../../dist/remote/agent-windows-containment.js";
import {
  inspectExternalWindowsAgents,
  assertNoExternalWindowsAgents,
} from "../../dist/remote/agent-windows-process-scan.js";
import { windowsJobCompile } from "../../dist/remote/agent-windows-job-native.js";

const exec = promisify(execFile);
const entry = fileURLToPath(import.meta.url);
const quote = (value) => "'" + value.replaceAll("'", "''") + "'";

const fixturePrefix = "ssh-native-job-proof-";
function fixtureRoot(path) {
  assert(lstatSync(path).isDirectory(), "Fixture root must be a real directory");
  const actual = realpathSync.native(path);
  const temp = realpathSync.native(tmpdir());
  const leaf = basename(actual);
  assert.equal(dirname(actual).toLowerCase(), temp.toLowerCase());
  assert.equal(leaf.toLowerCase(), basename(resolve(path)).toLowerCase());
  assert(leaf.startsWith(fixturePrefix) && leaf.length === fixturePrefix.length + 6);
  assert(lstatSync(actual).isDirectory());
  return actual;
}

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
  async function poll() {
    const contents = readOptional(path);
    if (contents !== undefined) return contents;
    if (Date.now() >= deadline) throw new Error("Native fixture timed out waiting for its peer");
    await delay(100);
    return poll();
  }
  return poll();
}

function startHost(root, mode, fixturePid) {
  const job = "Local\\ssh-mcp-pro-" + randomUUID().replaceAll("-", "");
  const script = [
    windowsJobCompile,
    "$env:SSHAUTOMATOR_JOB_NAME=" + quote(job),
    "[SshMcpNativeJob]::EnterHost($env:SSHAUTOMATOR_JOB_NAME)",
    "$env:SSHAUTOMATOR_JOB_HOST_PID=[string]$PID",
    "Remove-Item Env:NODE_OPTIONS,Env:NODE_PATH -ErrorAction SilentlyContinue",
    "& " +
      [process.execPath, entry, "--probe", mode, ...(fixturePid ? [String(fixturePid)] : [])]
        .map(quote)
        .join(" "),
    "exit $LASTEXITCODE",
  ].join("\n");
  return exec(
    join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { cwd: root, timeout: 90_000, maxBuffer: 64 * 1024, windowsHide: true },
  );
}

async function probe(mode, fixturePid) {
  const root = fixtureRoot(process.cwd());
  const containment = createWindowsContainment();
  const current = containment.leaseIdentity();
  assert(current.session, "Native session binding required");
  if (mode === "scan") {
    assert(Number.isSafeInteger(fixturePid) && fixturePid > 0);
    const candidates = inspectExternalWindowsAgents();
    assert(
      candidates.some(
        (item) => item.pid === fixturePid && item.kind === "ambiguous" && item.owner === "same",
      ),
      "External fixture agent was not identified",
    );
    assert.throws(() => assertNoExternalWindowsAgents(), /agent process exists/);
    containment.assertRelease();
    console.log("PASS: external agent process exclusion");
    return;
  }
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
    assert.throws(
      () =>
        containment.assertRecoveryOwnership({ ...previous, logonProof: undefined }, fixtureScan),
      /logon proof/i,
    );
    const badProof = { ...previous.logonProof, digest: "0".repeat(64) };
    assert.throws(
      () => containment.assertRecoveryOwnership({ ...previous, logonProof: badProof }, fixtureScan),
      /logon proof/i,
    );
    assert.equal(scans, 1);
    console.log(
      "PASS: same-logon memory proof across native hosts; missing and altered proof rejected",
    );
  } else {
    throw new Error("Unsupported native fixture mode");
  }
  containment.assertRelease();
  console.log("PASS: native previous job " + mode);
}

function signalRelease(root) {
  try {
    writeFileSync(join(root, "release"), "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

async function testExternalProcess(root) {
  const file = join(root, "agent.mjs");
  writeFileSync(file, "setTimeout(()=>{},120000);\n", { flag: "wx" });
  const child = spawn(process.execPath, [file], { cwd: root, windowsHide: true, stdio: "ignore" });
  const exited = once(child, "exit");
  exited.catch(() => {});
  try {
    await once(child, "spawn");
    assert(child.pid);
    const result = await startHost(root, "scan", child.pid);
    assert.match(result.stdout, /PASS: external agent process exclusion/);
    console.log(result.stdout.trim());
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    if (child.pid) await exited;
  }
}

async function run() {
  const root = fixtureRoot(mkdtempSync(join(realpathSync.native(tmpdir()), fixturePrefix)));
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
    await testExternalProcess(root);
    console.log(
      "PASS: Windows native job recovery proof (fixture scan only; no lease replacement).",
    );
  } finally {
    try {
      signalRelease(root);
      await holding;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

assert.equal(process.platform, "win32");
if (process.argv[2] === "--probe") {
  await probe(process.argv[3], Number(process.argv[4]));
} else {
  assert.equal(process.argv.length, 2);
  await run();
}
