// Watches of one file or folder on Linux, added on the open file or folder itself. Bun's `fs.watch` reads back the name of
// what it is given and adds its watch by that name, so a link that takes the name meanwhile is followed.
import { dlopen, FFIType, ptr, read, type Pointer } from 'bun:ffi';
import { closeSync } from 'node:fs';

export type WatchListener = (event: string, name: string | null) => void;
export interface ContainedWatcher {
  /** Ends the watch. A second call does nothing. */
  close(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** inotify(7). */
const NONBLOCK_CLOEXEC = 0o2004000;
const MODIFY = 0x2, ATTRIB = 0x4, IGNORED = 0x8000, OVERFLOW = 0x4000;
/** What `fs.watch` asks for: modify, attributes, moved from and to, create, delete, deleted itself, moved itself. */
const WATCHED = 0xfc6;
/** `struct inotify_event`: watch, mask, cookie and length, then the name padded with zeros. */
const HEADER = 16;
const ERRORS: Readonly<Record<number, readonly [code: string, message: string]>> = {
  13: ['EACCES', 'permission denied'], 12: ['ENOMEM', 'the computer is out of memory'], 24: ['EMFILE', 'too many open files or watchers (fs.inotify.max_user_instances)'],
  28: ['ENOSPC', 'this computer’s limit of watched files is reached (fs.inotify.max_user_watches)'],
};

interface Inotify {
  inotify_init1(flags: number): number;
  inotify_add_watch(instance: number, path: Pointer, mask: number): number;
  inotify_rm_watch(instance: number, watch: number): number;
  __errno_location(): Pointer | null;
}
let libc: Inotify | undefined;
const openLibc = (): Inotify => dlopen('libc.so.6', {
  inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
  inotify_add_watch: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  inotify_rm_watch: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  __errno_location: { args: [], returns: FFIType.ptr },
}).symbols;

function failure(calls: Inotify, call: string): Error {
  const at = calls.__errno_location(), number = at === null ? 0 : read.i32(at);
  const [code, message] = ERRORS[number] ?? [`E${number}`, `error ${number}`];
  return Object.assign(new Error(`${code}: ${message}, ${call}`), { code, errno: number, syscall: call });
}

class Watch implements ContainedWatcher {
  readonly errors = new Set<(error: Error) => void>();
  constructor(readonly listener: WatchListener, private readonly end: (watch: Watch) => void) {}
  on(_event: 'error', listener: (error: Error) => void): this { this.errors.add(listener); return this; }
  close(): void { this.end(this); }
}

/** One inotify instance with every watch of this process; it lasts while there is one. */
class Instance {
  /** By the kernel's number of the watch: the same file or folder has one, however often it is watched. */
  private readonly watches = new Map<number, Set<Watch>>();
  private count = 0;
  private readonly descriptor: number;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(private readonly calls: Inotify, private readonly ended: () => void) {
    this.descriptor = calls.inotify_init1(NONBLOCK_CLOEXEC);
    if (this.descriptor < 0) throw failure(calls, 'inotify_init1');
    this.reader = Bun.file(this.descriptor).stream().getReader();
    void this.follow();
  }

  add(path: string, listener: WatchListener): Watch {
    const number = this.calls.inotify_add_watch(this.descriptor, ptr(Buffer.from(`${path}\0`)), WATCHED);
    if (number < 0) {
      const error = failure(this.calls, 'inotify_add_watch');
      this.finish();
      throw error;
    }
    const sharing = this.watches.get(number) ?? new Set<Watch>();
    this.watches.set(number, sharing);
    const watch = new Watch(listener, closed => {
      if (!sharing.delete(closed)) return;
      this.count -= 1;
      // The kernel lets go by itself of what was deleted (`IGNORED`).
      if (!sharing.size && this.watches.get(number) === sharing) {
        this.watches.delete(number);
        this.calls.inotify_rm_watch(this.descriptor, number);
      }
      this.finish();
    });
    sharing.add(watch);
    this.count += 1;
    return watch;
  }

  /** Ends the instance once nothing is watched. */
  private finish(): void {
    if (this.count) return;
    this.ended();
    void this.reader.cancel().catch(() => undefined).finally(() => { closeSync(this.descriptor); });
  }

  private async follow(): Promise<void> {
    let rest: Uint8Array = new Uint8Array();
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) {
          if (this.count) throw new Error('GitSpace stopped hearing of changes to the files it watches');
          return;
        }
        rest = this.tell(rest.length ? Buffer.concat([rest, value]) : value);
      }
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      for (const watch of this.all()) for (const heard of watch.errors) heard(reason);
    }
  }

  private all(): Watch[] { return [...this.watches.values()].flatMap(sharing => [...sharing]); }

  /** Tells the listeners of each whole event in `bytes`, and answers what is left. */
  private tell(bytes: Uint8Array): Uint8Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    while (at + HEADER <= bytes.length) {
      const number = view.getInt32(at, true), mask = view.getUint32(at + 4, true), end = at + HEADER + view.getUint32(at + 12, true);
      if (end > bytes.length) break;
      const padded = bytes.subarray(at + HEADER, end), zero = padded.indexOf(0);
      const name = padded.length ? Buffer.from(padded.subarray(0, zero < 0 ? padded.length : zero)).toString('utf8') : null;
      at = end;
      if (mask & IGNORED) { this.watches.delete(number); continue; }
      const event = mask & (MODIFY | ATTRIB) ? 'change' : 'rename';
      // Events were lost: anything may have changed.
      for (const watch of mask & OVERFLOW ? this.all() : [...this.watches.get(number) ?? []]) watch.listener(event, name);
    }
    return bytes.slice(at);
  }
}

let instance: Instance | undefined;
/** Watches what `path` leads to as it is now: a folder's own entries, not what is in its folders. `path` is a pinned one
 * (`/proc/self/fd/…`); its descriptor may be closed once this returns. */
export function watchPinned(path: string, listener: WatchListener): ContainedWatcher {
  libc ??= openLibc();
  instance ??= new Instance(libc, () => { instance = undefined; });
  return instance.add(path, listener);
}
