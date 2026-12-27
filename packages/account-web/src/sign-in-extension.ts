// The GitSpace extension in this browser, for the card of a sign-in (`SignInCards.tsx`; `sign-in.ts` in browser-extension):
// it opens the provider's page in a new tab, stops the one address the tool waits for there, and gives it to the card.
// Without it, or with one from before 5.16, the card asks for the address instead. All goes through one `MessagePort`,
// whose other end the extension's script on this page holds: no other script here sees an address.
import { useEffect, useEffectEvent, useState } from 'react';
import type { LoopbackAddress } from '@gitspace/protocol-runtime/sign-in';
import { z } from 'zod';

const ReadySchema = z.object({ ready: z.literal(true), watching: z.array(z.string()) });
const MessageSchema = z.union([z.object({ n: z.number(), reply: z.unknown() }), z.object({ answer: z.object({ id: z.string(), address: z.string(), form: z.string().optional() }) })]);
/** What the extension opens and stops: the link's page, and the address and `state` it names; `form`: the page posts its
 * answer there. */
export type ExtensionPage = { url: string; form: boolean; address: LoopbackAddress; state: string | null; program: string; workspace: string };
type OnAnswer = (address: string, form: string | undefined) => void;

type Connection = { ask(message: object): Promise<unknown>; readonly cards: Map<string, OnAnswer> };
let connected: Connection | null = null;
/** Outlives the cards: one that is gone still tells the extension's tab how it went. */
function connection(): Connection {
  if (connected) return connected;
  const { port1: port, port2 } = new MessageChannel();
  const replies = new Map<number, (reply: unknown) => void>(), cards = new Map<string, OnAnswer>();
  let last = 0;
  const ask = (message: object) => {
    const { promise, resolve } = Promise.withResolvers<unknown>(), n = ++last;
    replies.set(n, resolve);
    port.postMessage({ n, message });
    return promise;
  };
  port.onmessage = ({ data }) => {
    const message = MessageSchema.safeParse(data).data;
    if (!message) return;
    if ('n' in message) { replies.get(message.n)?.(message.reply); replies.delete(message.n); return; }
    const { id, address, form } = message.answer, card = cards.get(id);
    if (card) card(address, form);
    else void ask({ op: 'result', id, said: 'GitSpace shows another page now, so nothing was sent. Go back to the workspace there and choose Open again.' });
  };
  window.postMessage({ gitspaceSignIn: 'connect' }, window.location.origin, [port2]);
  connected = { ask, cards };
  return connected;
}

export interface SignInExtension {
  /** Whether the page is open in this browser and its address comes back by itself. */
  readonly watching: boolean;
  /** Opens the page in a new tab; false when the extension didn't. */
  open(page: ExtensionPage): Promise<boolean>;
  /** Says in the page's tab how it went. */
  said(text: string): void;
  /** The sign-in is over: its address is stopped no longer. */
  stop(): void;
}
/** The extension for sign-in `id`; null where there is none, or `wanted` is false. `onAnswer` takes the address the
 * browser came back to, with the form it posted there if it did. */
export function useSignInExtension(id: string, wanted: boolean, onAnswer: OnAnswer): SignInExtension | null {
  const [watching, setWatching] = useState<boolean | null>(null);
  const answered = useEffectEvent<OnAnswer>((address, form) => { setWatching(false); onAnswer(address, form); });
  useEffect(() => {
    if (!wanted) return;
    const { ask, cards } = connection();
    let current = true;
    cards.set(id, (address, form) => answered(address, form));
    // Nothing answers where there is no extension, and the card stays as it is.
    void ask({ op: 'ready' }).then(reply => {
      const ready = ReadySchema.safeParse(reply).data;
      if (current && ready) setWatching(ready.watching.includes(id));
    });
    return () => { current = false; cards.delete(id); };
  }, [id, wanted]);
  if (watching === null) return null;
  const { ask } = connection();
  return {
    watching,
    async open(page) {
      const opened = z.object({ opened: z.literal(true) }).safeParse(await ask({ op: 'open', id, ...page })).success;
      if (opened) setWatching(true);
      return opened;
    },
    said(text) { void ask({ op: 'result', id, said: text }); },
    stop() { void ask({ op: 'stop', id }); },
  };
}
