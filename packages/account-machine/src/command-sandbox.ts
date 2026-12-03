// Whether this machine could confine the commands it runs for a workspace (#173). Only measured and reported: nothing
// here confines anything.
import { existsSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { MACHINE_FEATURES, commandSandboxFeature, type CommandSandbox } from '@gitspace/protocol/deployment';

/** `landlock_create_ruleset`'s system call number. System calls Linux added after 5.0 have one number on every
 * architecture: 444 on x86-64 and arm64 alike. */
const LANDLOCK_CREATE_RULESET = 444;
/** Its flag that asks for the kernel's highest Landlock ABI version instead of creating a ruleset. */
const LANDLOCK_CREATE_RULESET_VERSION = 1;

/** glibc's variadic `syscall`; its integer arguments pass as a fixed signature's do on x86-64 and arm64. Null where
 * there is no glibc to load. */
function openLibc() {
  try {
    return dlopen('libc.so.6', { syscall: { args: [FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.u32], returns: FFIType.i64 } });
  } catch { return null; }
}

/** The kernel's Landlock ABI version, from `landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)`. Null
 * off Linux, without glibc, or where the call fails: a kernel without Landlock or with it left out of the boot's
 * security modules (`EOPNOTSUPP`), or a seccomp filter that refuses the call. */
export function landlockAbi(): number | null {
  if (process.platform !== 'linux') return null;
  const libc = openLibc();
  if (libc === null) return null;
  try {
    const abi = Number(libc.symbols.syscall(LANDLOCK_CREATE_RULESET, null, 0, LANDLOCK_CREATE_RULESET_VERSION));
    return abi > 0 ? abi : null;
  } finally { libc.close(); }
}

let measured: CommandSandbox | undefined;
/** This machine's command sandbox: Landlock where the kernel answers an ABI version, Seatbelt on macOS with
 * `/usr/bin/sandbox-exec`, else unavailable. Measured on the first call, which the machine makes when it starts. */
export function commandSandbox(): CommandSandbox {
  if (measured === undefined) {
    const abi = landlockAbi();
    measured = abi !== null ? `landlock-abi-${abi}` : process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') ? 'seatbelt' : 'unavailable';
  }
  return measured;
}

/** What this machine reports in `features`: its build's (`MACHINE_FEATURES`), then its command sandbox. */
export function reportedMachineFeatures(): string[] {
  return [...MACHINE_FEATURES, commandSandboxFeature(commandSandbox())];
}
