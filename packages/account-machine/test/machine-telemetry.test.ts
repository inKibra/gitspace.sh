import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { parseLinuxMeminfo, sampleMachineTelemetry } from '../src/machine-telemetry.js';

test('parseLinuxMeminfo computes total and available bytes from /proc/meminfo without counting page cache as used', () => {
  const parsed = parseLinuxMeminfo([
    'MemTotal:       64771072 kB',
    'MemFree:         2000000 kB',
    'MemAvailable:   59822080 kB',
    'Buffers:          500000 kB',
  ].join('\n'));
  expect(parsed).toEqual({
    totalBytes: 64771072 * 1024,
    availableBytes: 59822080 * 1024,
  });
  expect(parseLinuxMeminfo('MemTotal: 1024 kB\n')).toBeNull();
});

test('sampleMachineTelemetry returns bounded CPU, memory, and disk telemetry for an existing directory', () => {
  const now = new Date('2026-12-13T12:00:00.000Z');
  const sample = sampleMachineTelemetry(tmpdir(), now);
  expect(sample.measuredAt).toBe('2026-12-13T12:00:00.000Z');
  expect(sample.cpu.cores).toBeGreaterThan(0);
  expect(sample.cpu.percent).toBeGreaterThanOrEqual(0);
  expect(sample.cpu.percent).toBeLessThanOrEqual(100);
  expect(sample.memory.totalBytes).toBeGreaterThan(0);
  expect(sample.memory.percent).toBeGreaterThanOrEqual(0);
  expect(sample.memory.percent).toBeLessThanOrEqual(100);
  expect(sample.disk.totalBytes).toBeGreaterThan(0);
  expect(sample.disk.percent).toBeGreaterThanOrEqual(0);
  expect(sample.disk.percent).toBeLessThanOrEqual(100);
});
