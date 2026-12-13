import { readFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import type { MachineTelemetrySample } from '@gitspace/protocol';

/** Parses Linux `/proc/meminfo` for `MemTotal` and `MemAvailable` (bytes), avoiding counting page cache as used RAM. */
export function parseLinuxMeminfo(text: string): { totalBytes: number; availableBytes: number } | null {
  const totalMatch = /^MemTotal:\s+(\d+)\s+kB$/mu.exec(text);
  const availMatch = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(text);
  if (!totalMatch || !availMatch) return null;
  return {
    totalBytes: Number(totalMatch[1]) * 1024,
    availableBytes: Number(availMatch[1]) * 1024,
  };
}

function sampleMemory(): { totalBytes: number; usedBytes: number; availableBytes: number; percent: number } {
  let totalBytes = totalmem();
  let availableBytes = freemem();
  if (process.platform === 'linux') {
    try {
      const parsed = parseLinuxMeminfo(readFileSync('/proc/meminfo', 'utf8'));
      if (parsed && parsed.totalBytes > 0) {
        totalBytes = parsed.totalBytes;
        availableBytes = Math.min(parsed.totalBytes, parsed.availableBytes);
      }
    } catch { /* Fall back to os.totalmem/os.freemem. */ }
  }
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const percent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  return { totalBytes, usedBytes, availableBytes, percent };
}

function sampleDisk(diskPath: string): { totalBytes: number; usedBytes: number; availableBytes: number; percent: number } {
  try {
    const stat = statfsSync(diskPath);
    const totalBytes = Math.max(0, Math.round(stat.bsize * stat.blocks));
    const availableBytes = Math.max(0, Math.round(stat.bsize * stat.bavail));
    const freeBytes = Math.max(0, Math.round(stat.bsize * stat.bfree));
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const percent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
    return { totalBytes, usedBytes, availableBytes, percent };
  } catch {
    return { totalBytes: 0, usedBytes: 0, availableBytes: 0, percent: 0 };
  }
}

/** Collects an instantaneous CPU load, memory, and disk snapshot using fast OS syscalls (no subprocesses). */
export function sampleMachineTelemetry(diskPath: string, now: Date = new Date()): MachineTelemetrySample {
  const cores = Math.max(1, cpus().length);
  const load1m = Math.max(0, Number((loadavg()[0] ?? 0).toFixed(2)));
  const cpuPercent = Math.min(100, Math.round((load1m / cores) * 100));
  return {
    measuredAt: now.toISOString(),
    cpu: { load1m, cores, percent: cpuPercent },
    memory: sampleMemory(),
    disk: sampleDisk(diskPath),
  };
}
