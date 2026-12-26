// Processes on macOS through libproc. `ps` is set-user-ID root there, which nothing inside a Seatbelt boundary may run;
// libproc answers for the boundary's own processes.
import { dlopen, FFIType, ptr, type Pointer } from 'bun:ffi';

/** `struct proc_bsdinfo` (sys/proc_info.h): its size and the fields read here. */
const BSD_INFO = { flavor: 3, size: 136, status: 4, pid: 12, ppid: 16, startSeconds: 120, startMicroseconds: 128 };
const ALL_PIDS = 1;
/** `pbi_status` of a process that ended and waits for its parent. */
const ZOMBIE = 5;

interface Libproc {
  proc_listpids(type: number, typeInfo: number, buffer: Pointer, size: number): number;
  proc_pidinfo(pid: number, flavor: number, argument: number, buffer: Pointer, size: number): number;
}
let libproc: Libproc | undefined;
const openLibproc = (): Libproc => dlopen('/usr/lib/libproc.dylib', {
  proc_listpids: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
}).symbols;

export interface MacProcess { readonly pid: number; readonly ppid: number; readonly started: string }

/** The process `pid`; null when it ended or this one may not see it. */
export function macProcess(pid: number): MacProcess | null {
  libproc ??= openLibproc();
  const info = Buffer.alloc(BSD_INFO.size);
  if (libproc.proc_pidinfo(pid, BSD_INFO.flavor, 0, ptr(info), info.length) !== info.length || info.readUInt32LE(BSD_INFO.status) === ZOMBIE) return null;
  return { pid, ppid: info.readUInt32LE(BSD_INFO.ppid), started: `${info.readBigUInt64LE(BSD_INFO.startSeconds)}.${info.readBigUInt64LE(BSD_INFO.startMicroseconds)}` };
}

/** Every process this one may see. */
export function macProcesses(): MacProcess[] {
  libproc ??= openLibproc();
  const pids = Buffer.alloc(4 * 65_536);
  const bytes = libproc.proc_listpids(ALL_PIDS, 0, ptr(pids), pids.length);
  const found: MacProcess[] = [];
  for (let offset = 0; offset + 4 <= bytes; offset += 4) {
    const pid = pids.readInt32LE(offset);
    const process = pid > 0 ? macProcess(pid) : null;
    if (process) found.push(process);
  }
  return found;
}
