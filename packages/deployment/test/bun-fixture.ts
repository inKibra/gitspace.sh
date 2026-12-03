import { createHash } from 'node:crypto';
import { NATIVE_UPSTREAMS, type MachineNativeFile } from '@gitspace/protocol/machine-release';

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A zip archive holding `files` uncompressed (method 0), each an executable regular file, as `unzip` reads it. */
export function storedZip(files: Record<string, Uint8Array>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [path, data] of Object.entries(files)) {
    const name = encoder.encode(path);
    const crc = Bun.hash.crc32(data);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, data.byteLength, true);
    header.setUint32(22, data.byteLength, true);
    header.setUint16(26, name.byteLength, true);
    local.push(new Uint8Array(header.buffer), name, data);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 0x031e, true); // made by Unix, so the external attributes carry the file mode
    entry.setUint16(6, 20, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, data.byteLength, true);
    entry.setUint32(24, data.byteLength, true);
    entry.setUint16(28, name.byteLength, true);
    entry.setUint32(38, (0o100755 << 16) >>> 0, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.byteLength + data.byteLength;
  }
  const centralSize = central.reduce((size, part) => size + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Object.keys(files).length, true);
  end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Uint8Array(Buffer.concat([...local, ...central, new Uint8Array(end.buffer)]));
}

/**
 * A pinned Bun for a release on the Bun running the tests: an upstream-shaped zip whose member is a launcher for this
 * process's Bun (`exec <execPath> "$@"`), so whatever runs it — `--version`, an assembly, a host — runs on this Bun.
 * `mark` makes each invocation append its arguments to a file first. Pinned with the zip's and the launcher's digests.
 */
export function bunFixture(options: { mark?: string; version?: string; glibc?: string } = {}): { pin: MachineNativeFile; archive: Uint8Array<ArrayBuffer>; executable: Uint8Array<ArrayBuffer> } {
  const version = options.version ?? Bun.version;
  const record = options.mark ? `printf '%s\\n' "$*" >> '${options.mark}'\n` : '';
  const executable = new TextEncoder().encode(`#!/bin/sh\n${record}exec '${process.execPath}' "$@"\n`);
  const member = 'bun-test/bun';
  const archive = storedZip({ [member]: executable });
  return {
    archive, executable,
    pin: {
      version, url: `${NATIVE_UPSTREAMS.bun}bun-v${version}/bun-test.zip`, sha256: digest(archive), size: archive.byteLength, member,
      executable: { sha256: digest(executable), size: executable.byteLength }, abi: { os: 'linux', glibc: options.glibc ?? '2.17' },
    },
  };
}
