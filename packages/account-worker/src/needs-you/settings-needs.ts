// The Settings half of Needs you: every source read side by side. One that fails, or takes too long, leaves its rows out
// and is named, so one slow object never holds up the list.
import type { NeedPart, SettingsNeed } from '@gitspace/protocol/needs-you';
import type { NeedsReader, NeedsSource } from './reader.js';

/** How long a source has. */
export const SOURCE_LIMIT_MS = 4_000;

export async function settingsNeeds(reader: NeedsReader, sources: readonly NeedsSource[], limitMs = SOURCE_LIMIT_MS): Promise<{ settings: SettingsNeed[]; unread: NeedPart[] }> {
  const read = await Promise.all(sources.map(async (source) => {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(new Error(`took longer than ${limitMs} ms`)), limitMs);
    try { return { part: source.part, rows: await Promise.race([source.read(reader), late.promise]) }; }
    catch (error) {
      console.error(JSON.stringify({ event: 'needs_you_source_failed', part: source.part, message: error instanceof Error ? error.message : String(error) }));
      return { part: source.part, rows: null };
    } finally { clearTimeout(timer); }
  }));
  return {
    settings: read.flatMap(({ rows }) => (rows ?? []).map((row): SettingsNeed => ({ item: null, projectIds: null, since: null, note: null, more: null, ask: null, waitsFor: null, workspace: null, ...row }))),
    unread: [...new Set(read.flatMap(({ part, rows }) => rows === null ? [part] : []))],
  };
}
