import { useContext, useMemo, type ReactNode } from 'react';
import { RuntimeIdentitySchema, SITE_CHOICES } from '@gitspace/protocol-runtime';
import { rpcClient } from '../rpc-client.js';
import { InboxSourcesContext } from './data.js';
import type { InboxLine } from './lines.js';
import { useInbox } from './useInbox.js';

/** A question a card may answer in place: one of the main agent's, its choices whole. */
export interface CardAsk { questionId: string; choices: readonly string[] }
/** What waits for the person, as the Board reads it: the Inbox's lines, and by workspace the question a card answers. */
export interface Waits { lines: readonly InboxLine[]; asks: ReadonlyMap<string, CardAsk> }

/** A card shows this many answers; a question with more is answered where it stands. */
const CARD_CHOICES = 3;
/** A choice this long may be cut (`WaitingChoicesSchema`), and a cut one is no answer. */
const CUT_AT = 80;
/** The choices of a question about a site. They leave out allowing it, which only its own card offers. */
const SITE_ONLY: readonly string[] = Object.values(SITE_CHOICES);

function Read({ children }: { children(waits: Waits): ReactNode }) {
  const { lines } = useInbox(null), rows = useContext(InboxSourcesContext)?.rows;
  const waits = useMemo((): Waits => ({ lines, asks: new Map((rows ?? []).flatMap((row): [string, CardAsk][] => {
    const asked = row.waiting?.items.filter((item) => 'conversation' in item && item.conversation.agent === null) ?? [], [item] = asked;
    return item?.kind === 'ask' && item.choices.length > 0 && item.choices.length <= CARD_CHOICES && item.choices.every((choice) => choice.length < CUT_AT) && !item.choices.every((choice) => SITE_ONLY.includes(choice)) ? [[row.workspaceId, { questionId: item.key, choices: item.choices }]] : [];
  })) }), [lines, rows]);
  return <>{children(waits)}</>;
}

/** Gives `children` what waits for the person; null outside the account's Inbox. */
export function WithWaits({ children }: { children(waits: Waits | null): ReactNode }) {
  return useContext(InboxSourcesContext) === null ? <>{children(null)}</> : <Read>{children}</Read>;
}

/** Answers a question with one of its choices. */
export async function answerAsk(projectId: string, workspaceId: string, questionId: string, choice: string): Promise<void> {
  const answered = await rpcClient.runtime.answer({ ...RuntimeIdentitySchema.parse({ projectId, workspaceId }), questionId, answer: [choice] });
  if (answered.status === 'error') throw answered.error;
}
