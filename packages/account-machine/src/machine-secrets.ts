// The secrets GitSpace's host and machine processes are started with. Their environment is where one starts the other, of
// any release, and where nothing else should find them: the kernel shows a process's first environment to every program
// of its user for as long as it runs. Each process takes them once, at its start, and keeps them in memory alone.
import { dlopen, toArrayBuffer } from 'bun:ffi';

const NAMES = ['GITSPACE_MACHINE_SIGNING_PRIVATE_KEY', 'GITSPACE_CONTROL_TOKEN'] as const;
type SecretName = typeof NAMES[number];

const taken = new Map<SecretName, string>();

/** Takes the secrets out of this process's environment: later children inherit none, and `/proc/<pid>/environ` (or
 * `ps`, on macOS) no longer shows them. */
export function takeMachineSecrets(): void {
  for (const name of NAMES) {
    const value = process.env[name];
    if (value === undefined) continue;
    // A copy, since the bytes the value came from are about to be cleared.
    taken.set(name, Buffer.from(value).toString());
    try { clearInitial(name); }
    catch (error) { console.warn(JSON.stringify({ event: 'machine_secret_not_cleared', name, error: error instanceof Error ? error.message : String(error) })); }
    delete process.env[name];
  }
}

/** A secret of this process, taken from its environment or still there (a tool or test that never took it). */
export function machineSecret(name: SecretName): string | undefined { return taken.get(name) ?? process.env[name]; }

/** The secrets as environment, for a host, updater or machine generation this process starts. */
export function machineSecretEnvironment(): Record<string, string> {
  return Object.fromEntries(NAMES.flatMap(name => { const value = machineSecret(name); return value === undefined ? [] : [[name, value]]; }));
}

/** Overwrites the value where the process was handed it. */
function clearInitial(name: SecretName): void {
  const libc = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', {
    getenv: { args: ['cstring'], returns: 'ptr' }, strlen: { args: ['ptr'], returns: 'u64' },
  });
  try {
    const at = libc.symbols.getenv(Buffer.from(`${name}\0`));
    if (at) new Uint8Array(toArrayBuffer(at, 0, Number(libc.symbols.strlen(at)))).fill(0);
  } finally { libc.close(); }
}
