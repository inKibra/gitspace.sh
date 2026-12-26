import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) return false;
    }
    return true;
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** The arguments and environment a process was started with. */
export async function startedWith(pid: number): Promise<{ args: string[]; environment: NodeJS.ProcessEnv }> {
  let args: string[];
  let entries: string[];
  if (process.platform === 'linux') {
    args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean);
    entries = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').filter(Boolean);
  } else if (process.platform === 'darwin') {
    // KERN_PROCARGS2 returns the actual argv and environment, without ps quoting/truncation.
    const { dlopen, FFIType, ptr } = await import('bun:ffi');
    const libc = dlopen('/usr/lib/libSystem.B.dylib', {
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    try {
      const mib = new Int32Array([1, 49, pid]);
      const bytes = new Uint8Array(2 * 1024 * 1024);
      const size = new BigUint64Array([BigInt(bytes.length)]);
      if (libc.symbols.sysctl(ptr(mib), 3, ptr(bytes), ptr(size), null, 0) !== 0)
        throw new Error('Cannot read the environment of a process');
      const count = new DataView(bytes.buffer).getInt32(0, true);
      const end = Number(size[0]);
      let offset = 4;
      while (offset < end && bytes[offset] !== 0) offset++;
      while (offset < end && bytes[offset] === 0) offset++;
      const parts = new TextDecoder().decode(bytes.subarray(offset, end)).split('\0');
      args = parts.slice(0, count);
      entries = parts.slice(count).filter(Boolean);
    } finally {
      libc.close();
    }
  } else throw new Error(`Reading a process's environment is unsupported on ${process.platform}`);
  return {
    args,
    environment: Object.fromEntries(
      entries.map((entry) => {
        const split = entry.indexOf('=');
        return [entry.slice(0, split), entry.slice(split + 1)];
      }),
    ),
  };
}

/** Whether `pid` is a live process of the machine whose environment root is `root`: a host, a machine process or an
 * updater, all started with that root. A recorded pid alone proves nothing: after the computer restarts, or once pids
 * wrap, another process can have it. */
export async function isMachineProcess(root: string, pid: number): Promise<boolean> {
  try {
    if (!alive(pid)) return false;
    const { environment } = await startedWith(pid);
    return environment.GITSPACE_ENVIRONMENT_ROOT !== undefined && resolve(environment.GITSPACE_ENVIRONMENT_ROOT) === resolve(root);
  } catch {
    // Gone meanwhile, or another user's: neither is this machine's.
    return false;
  }
}
