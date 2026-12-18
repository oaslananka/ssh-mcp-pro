import { statfs } from "node:fs/promises";
import os from "node:os";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function cpuSample() {
  return os.cpus().reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.idle + times.user + times.nice + times.sys + times.irq,
    }),
    { idle: 0, total: 0 },
  );
}

async function cpuUsage() {
  const start = cpuSample();
  await delay(200);
  const end = cpuSample();
  const total = end.total - start.total;
  const idle = end.idle - start.idle;
  return total > 0 && idle >= 0 && idle <= total
    ? Math.round((1000 * (total - idle)) / total) / 10
    : null;
}

export async function windowsHealth() {
  const root = win32.parse(os.homedir()).root;
  const [cpu, disk] = await Promise.all([
    cpuUsage().catch(() => null),
    /^[a-z]:[\\/]$/iu.test(root) ? statfs(root).catch(() => null) : null,
  ]);
  return {
    UptimeSeconds: Math.floor(os.uptime()),
    CpuUsagePercent: cpu,
    HomeDrive: disk ? root : null,
    DiskTotalBytes: disk ? disk.blocks * disk.bsize : null,
    DiskAvailableBytes: disk ? disk.bavail * disk.bsize : null,
  };
}
