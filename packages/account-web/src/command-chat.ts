// The person's chat with GitSpace as Cmd+K holds it (`CommandChat.tsx` draws it): the part of it on screen, read when they
// turn to it, and each answer as it is written. The chat itself is GitSpace's (`assistant.chat.*`): a reload, another tab
// or another browser reads the same one, and an answer goes on without this page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatEntry, ChatEvent, ChatHit, ChatPage, ChatPlace } from '@gitspace/protocol/assistant-chat';
import type { WorkspaceFound } from '@gitspace/protocol/workspace-search';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';

/** What the dialog asks GitSpace. Tests and the mock page bring their own. */
export interface ChatClient {
  read(at: { before?: string; after?: string; around?: string }): Promise<ChatPage>;
  search(query: string): Promise<readonly ChatHit[]>;
  /** Workspaces by what their work was about, archived ones too. */
  find(query: string): Promise<readonly WorkspaceFound[]>;
  ask(input: { id: string; question: string; place: ChatPlace | null }): Promise<ChatEntry>;
  follow(id: string, signal: AbortSignal): AsyncIterable<ChatEvent>;
  press(id: string, nonce: string): Promise<ChatEntry>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

async function answered<T>(what: string, call: Promise<{ status: 'ok'; value: T } | { status: 'error'; error: unknown }>): Promise<T> {
  const result = await call;
  if (result.status === 'error') throw new Error(rpcErrorMessage(result.error, what));
  return result.value;
}

export const chatClient: ChatClient = {
  read: (at) => answered('Read your chat', rpcClient.assistant.chat.read(at)),
  search: (query) => answered('Search your chat', rpcClient.assistant.chat.search({ query })),
  find: (query) => answered('Search workspaces', rpcClient.workspace.search({ query })),
  ask: (input) => answered('Ask GitSpace', rpcClient.assistant.chat.ask(input)),
  async *follow(id, signal) {
    for await (const event of rpcClient.assistant.chat.follow({ id }, { signal })) {
      if (event.status === 'error') throw new Error(rpcErrorMessage(event.error, 'Read the answer'));
      yield event.value;
    }
  },
  press: (id, nonce) => answered('Make the change', rpcClient.assistant.chat.do({ id, nonce })),
  async delete(id) { await answered('Delete it', rpcClient.assistant.chat.delete({ id })); },
  async clear() { await answered('Delete your chat', rpcClient.assistant.chat.clear({})); },
};

/** An answer being written: what GitSpace's records say already, and the words so far. */
export interface Writing { status: string | null; round: number; text: string }

/** How often, and how long apart, an answer whose connection broke is picked up again. */
const FOLLOW_TRIES = 4;
const FOLLOW_PAUSE_MS = 1_500;

const NAME_CHARACTERS = 60;
/** What a workspace started from `entry` is called and first told, for the person to change before they create it. */
export function workspaceFrom(entry: Pick<ChatEntry, 'question' | 'answer'>): { name: string; branch: string; prompt: string } {
  const asked = entry.question.replace(/\s+/gu, ' ').replace(/[\s?!.…]+$/u, '');
  const name = asked.length <= NAME_CHARACTERS ? asked : asked.slice(0, NAME_CHARACTERS).replace(/\s+\S*$/u, '');
  const branch = name.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f'’]/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
  return { name, branch, prompt: entry.answer === null ? entry.question : `${entry.question}\n\nWhen I asked GitSpace this, it answered:\n\n${entry.answer}` };
}

export interface CommandChatState {
  /** The part of the chat on screen, oldest first; null until it was read. */
  entries: readonly ChatEntry[] | null;
  older: boolean;
  newer: boolean;
  loading: boolean;
  error: string | null;
  writing: Readonly<Record<string, Writing>>;
  /** Whether an answer is on its way, which the next question waits for. */
  busy: boolean;
  /** Reads the end of the chat, or what is around one exchange. */
  open(around?: string): Promise<void>;
  more(which: 'older' | 'newer'): Promise<void>;
  /** Asks; false when nothing was asked, so the words stay in the field. */
  ask(question: string, place: ChatPlace | null): Promise<boolean>;
  press(id: string, nonce: string): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
}

const EMPTY: ChatPage = { entries: [], older: false, newer: false };
const says = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function useCommandChat(client: ChatClient): CommandChatState {
  const [page, setPage] = useState<ChatPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [writing, setWriting] = useState<Record<string, Writing>>({});
  const [asking, setAsking] = useState(false);
  const following = useRef(new Map<string, AbortController>());
  /** Counts the reads, so an answer to an earlier one doesn't replace a later one's. */
  const reads = useRef(0);
  const shown = useRef(page);
  shown.current = page;

  const put = useCallback((entry: ChatEntry) => setPage((current) => current && { ...current, entries: current.entries.map((other) => other.id === entry.id ? entry : other) }), []);

  /** Watches the answer to `id` until it is there, across broken connections. */
  const follow = useCallback(async (id: string) => {
    if (following.current.has(id)) return;
    const stop = new AbortController();
    following.current.set(id, stop);
    let lost: unknown = null;
    try {
      for (let tries = 0; tries < FOLLOW_TRIES && !stop.signal.aborted; tries++) {
        try {
          // A connection starts with the whole answer so far.
          let so: Writing | null = null;
          for await (const event of client.follow(id, stop.signal)) {
            if (event.type === 'entry') {
              if (event.entry.state === 'answering') break;
              put(event.entry);
              return;
            }
            const now: Writing = event.type === 'status' ? { status: event.text, round: 0, text: '' }
              : { status: so?.status ?? null, round: event.round, text: so?.round === event.round ? so.text + event.delta : event.delta };
            so = now;
            setWriting((current) => ({ ...current, [id]: now }));
          }
        } catch (cause) { lost = cause; }
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, FOLLOW_PAUSE_MS);
        await promise;
      }
      if (!stop.signal.aborted) setError(`The connection to the answer broke${lost === null ? '' : ` (${says(lost)})`}. Turn to the chat again to see it.`);
    } finally {
      following.current.delete(id);
      setWriting(({ [id]: _done, ...rest }) => rest);
    }
  }, [client, put]);

  useEffect(() => {
    const open = following.current;
    return () => { for (const stop of open.values()) stop.abort(); };
  }, []);

  const read = useCallback(async (at: Parameters<ChatClient['read']>[0], join: (current: ChatPage, next: ChatPage) => ChatPage): Promise<void> => {
    const turn = ++reads.current;
    setLoading(true);
    try {
      const next = await client.read(at);
      if (turn !== reads.current) return;
      setPage((current) => join(current ?? EMPTY, next));
      setError(null);
      for (const entry of next.entries) if (entry.state === 'answering') void follow(entry.id);
    } catch (cause) {
      if (turn === reads.current) setError(says(cause));
    } finally {
      if (turn === reads.current) setLoading(false);
    }
  }, [client, follow]);

  const open = useCallback((around?: string) => read(around === undefined ? {} : { around }, (_current, next) => next), [read]);

  const more = useCallback(async (which: 'older' | 'newer') => {
    const current = shown.current;
    const edge = which === 'older' ? current?.entries[0] : current?.entries.at(-1);
    if (!current?.[which] || edge === undefined) return;
    await read(which === 'older' ? { before: edge.id } : { after: edge.id }, (now, next) => {
      const there = new Set(now.entries.map((entry) => entry.id));
      const fresh = next.entries.filter((entry) => !there.has(entry.id));
      return which === 'older' ? { entries: [...fresh, ...now.entries], older: next.older, newer: now.newer } : { entries: [...now.entries, ...fresh], older: now.older, newer: next.newer };
    });
  }, [read]);

  const ask = useCallback(async (question: string, place: ChatPlace | null) => {
    setAsking(true);
    setError(null);
    try {
      // An answer belongs at the end of the chat, not after what a search opened.
      if (shown.current === null || shown.current.newer) await open();
      const entry = await client.ask({ id: crypto.randomUUID(), question, place });
      setPage((current) => ({ ...(current ?? EMPTY), entries: [...(current ?? EMPTY).entries.filter((other) => other.id !== entry.id), entry] }));
      if (entry.state === 'answering') void follow(entry.id);
      return true;
    } catch (cause) {
      setError(says(cause));
      return false;
    } finally { setAsking(false); }
  }, [client, follow, open]);

  const press = useCallback(async (id: string, nonce: string) => {
    try { put(await client.press(id, nonce)); setError(null); }
    catch (cause) { setError(says(cause)); }
  }, [client, put]);

  const remove = useCallback(async (id: string) => {
    try {
      await client.delete(id);
      following.current.get(id)?.abort();
      setPage((current) => current && { ...current, entries: current.entries.filter((entry) => entry.id !== id) });
      setError(null);
    } catch (cause) { setError(says(cause)); }
  }, [client]);

  const clear = useCallback(async () => {
    try {
      await client.clear();
      for (const stop of following.current.values()) stop.abort();
      reads.current += 1;
      setLoading(false);
      setPage(EMPTY);
      setError(null);
    } catch (cause) { setError(says(cause)); }
  }, [client]);

  const busy = asking || page?.entries.some((entry) => entry.state === 'answering') === true;
  return useMemo(() => ({ entries: page?.entries ?? null, older: page?.older ?? false, newer: page?.newer ?? false, loading, error, writing, busy, open, more, ask, press, remove, clear }),
    [page, loading, error, writing, busy, open, more, ask, press, remove, clear]);
}
