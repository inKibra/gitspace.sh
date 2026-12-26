import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, type ConversationId, type Harness } from '@earendil-works/pi-durable';
import { boundedReplay } from '@gitspace/runtime-core';

// Retain the persisted document kind so acknowledged cache notices are not emitted again.
export const CacheNoticesDoc = defineDoc<{ seen: Record<string, boolean> }>({ kind: 'gitspace.replica-notices', version: 1, scope: 'session', initial: () => ({ seen: {} }), checkpointWhen: boundedReplay });

/** Appends a line to a conversation that its agent reads on its next turn; it starts none. A `key` appends it at most
 * once, across restarts too; several say what one line covers, which is appended while one of them is new. `source`
 * labels it. */
export async function appendNotice(harness: Harness, conversationId: ConversationId, text: string, key?: string | readonly string[], source = 'Machine'): Promise<void> {
  await harness.commit(async tx => {
    const keys = typeof key === 'string' ? [key] : key ?? [];
    if (keys.length) {
      const { seen } = await tx.doc(CacheNoticesDoc);
      if (keys.every(each => seen[each])) return;
      for (const each of keys) seen[each] = true;
    }
    await tx.appendEntry(conversationId, { kind: 'gitspace.machine-notice', data: { source }, model: [{ role: 'user', content: text, timestamp: Date.now() }] });
  }, BACKGROUND_CONTEXT);
}
