import { coalesced } from './coalesced.js';
import type { MachineGitLfsKeeper, UncommittedLfsObject } from './git-lfs.js';

/** A large file is sent once its contents stood this long: one still being edited is sent once, not at every save. */
export const LARGE_FILE_REST_MS = 20_000;
/** The first wait after a failure, doubled each time up to `RETRY_MAX_MS`, which is also the wait for room. */
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

export interface LargeFileUploadsOptions {
  keeper: MachineGitLfsKeeper;
  /** The contents of an object, until `signal` aborts. */
  source(object: UncommittedLfsObject, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
  schedule(milliseconds: number, action: () => void): () => void;
  /** The cloud answered, or did not. `arrived`: contents are there now, so the next capture can send their files. */
  answered(arrived: boolean): void;
}

/**
 * Sends the contents of one repository's large files that no commit holds to the cloud. A capture that finds them there
 * takes the files into the workspace's version; until then it holds them back and names them here (`want`). Nothing a
 * capture sends waits for an upload.
 */
export class LargeFileUploads {
  private wanted = new Map<string, UncommittedLfsObject>();
  private readonly resting = new Map<string, () => void>();
  private readonly rested = new Set<string>();
  /** What the cloud last held room for, by this machine's wish. */
  private held = new Set<string>();
  private refused = new Set<string>();
  private failures = 0;
  private retry: (() => void) | null = null;
  private current: { oid: string; abort: AbortController } | null = null;
  private stopped = false;
  private readonly send = coalesced(() => this.sendRested());

  constructor(private readonly options: LargeFileUploadsOptions) {}

  /** Why files are held back: `sending` until they went, `full` when the project has no room for some; null while the
   * cloud does not say that it takes them. */
  get waits(): 'sending' | 'full' | null {
    return this.failures > 0 ? null : this.refused.size > 0 ? 'full' : 'sending';
  }

  /** Whether the last capture held files back. */
  get waiting(): boolean { return this.wanted.size > 0; }

  /** The objects of the files the last capture held back, in place of those before. */
  want(objects: readonly UncommittedLfsObject[]): void {
    if (this.stopped) return;
    this.wanted = new Map(objects.map(object => [object.oid, object]));
    for (const [oid, cancel] of this.resting) if (!this.wanted.has(oid)) { cancel(); this.resting.delete(oid); }
    for (const oid of [...this.rested, ...this.refused]) if (!this.wanted.has(oid)) { this.rested.delete(oid); this.refused.delete(oid); }
    if (this.current && !this.wanted.has(this.current.oid)) this.current.abort.abort(new Error('The file changed'));
    for (const oid of this.wanted.keys()) {
      if (this.rested.has(oid) || this.resting.has(oid)) continue;
      this.resting.set(oid, this.options.schedule(LARGE_FILE_REST_MS, () => { this.resting.delete(oid); this.rested.add(oid); void this.send(); }));
    }
    if ([...this.held].some(oid => !this.wanted.has(oid))) void this.send();
  }

  /** Sends everything wanted now, rested or not. */
  async flush(): Promise<void> {
    for (const [oid, cancel] of this.resting) { cancel(); this.resting.delete(oid); this.rested.add(oid); }
    if (this.rested.size > 0) await this.send();
  }

  stop(): void {
    this.stopped = true;
    this.retry?.();
    for (const cancel of this.resting.values()) cancel();
    this.resting.clear();
    this.current?.abort.abort(new Error('The checkout is no longer followed'));
  }

  private async sendRested(): Promise<void> {
    if (this.stopped) return;
    this.retry?.();
    this.retry = null;
    const objects = [...this.wanted.values()].filter(object => this.rested.has(object.oid));
    if (!objects.length && !this.held.size) return;
    let arrived = false;
    try {
      const { kept, stored } = await this.options.keeper.keep(objects);
      const room = new Set<string>(kept.map(object => object.oid)), present = new Set<string>(stored.map(object => object.oid));
      this.held = room;
      this.refused = new Set(objects.filter(object => !room.has(object.oid)).map(object => object.oid));
      for (const object of objects) {
        if (!room.has(object.oid) || !this.wanted.has(object.oid) || this.stopped) continue;
        if (!present.has(object.oid)) {
          const abort = new AbortController();
          this.current = { oid: object.oid, abort };
          try { await this.options.keeper.put(object, await this.options.source(object, abort.signal)); }
          catch (error) { if (!abort.signal.aborted) throw error; continue; }
          finally { this.current = null; }
        }
        arrived = true;
      }
      this.failures = 0;
      if (this.refused.size > 0) this.sendAgainAfter(RETRY_MAX_MS);
    } catch (error) {
      if (this.stopped) return;
      this.failures += 1;
      console.error('[runtime-large-files]', error instanceof Error ? error.message : String(error));
      this.sendAgainAfter(Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (this.failures - 1)));
    }
    if (!this.stopped) this.options.answered(arrived);
  }

  private sendAgainAfter(milliseconds: number): void {
    this.retry = this.options.schedule(milliseconds, () => { this.retry = null; void this.send(); });
  }
}
