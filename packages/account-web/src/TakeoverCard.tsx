import { useContext, useState } from 'react';
import { questionState, TAKEOVER_ANSWERS, TAKEOVER_CHOICES, type RuntimeQuestion, type RuntimeTakeoverQuestion } from '@gitspace/protocol-runtime';
import type { RuntimeSessionCommand } from '@gitspace/protocol-runtime/session-controls';
import { Badge, Button, useShape } from '@gitspace/ui';
import { Cloud01, Monitor01 } from '@untitledui/icons';
import { GitSpaceMarkdown } from './GitSpaceMarkdown.js';
import { CLOSED_REASON, type QuestionCards } from './QuestionCards.js';
import { ResourceNavigation } from './ResourceNavigation.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { WATCH_REFRESH_MS, useTabPreview } from './RuntimeBrowserTab.js';

/** The tab as it looks now, so one sees what to take over; nothing while the browser gives no picture. */
function TabPicture({ card, cards }: { card: RuntimeTakeoverQuestion; cards: QuestionCards }) {
  const { preview } = useTabPreview(card.groupId, card.targetId, cards.request, WATCH_REFRESH_MS), image = preview?.image;
  return image ? <img className="w-full rounded-lg border border-border" src={`data:${image.mediaType};base64,${image.data}`} alt={`${card.title} as it looks now`} /> : null;
}

/**
 * An ask_takeover card (docs/APERTURE-DESIGN.md §7.2), in the look of the agent's questions: why the agent asks, the
 * browser and the tab, and Take over or Not now. Take over makes you the tab's holder, then brings the tab to the front
 * in Chrome or shows the cloud browser's in the viewer; while you hold it the card says so and offers Resume agent.
 * Until you take the tab you can Dismiss the card. A card that ended (handed back, Not now, or closed unanswered) is
 * read-only and says how it ended.
 */
export function TakeoverCard({ question, card, cards }: { question: RuntimeQuestion; card: RuntimeTakeoverQuestion; cards: QuestionCards }) {
  const shape = useShape();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openResource = useContext(ResourceNavigation);
  const watch = (): void => openResource?.({ view: { kind: 'tab', browser: card.source, groupId: card.groupId, targetId: card.targetId, title: card.title, url: card.url, label: card.browser } });
  const target = { groupId: card.groupId, targetId: card.targetId };
  const chrome = card.source === 'chrome';
  const state = questionState(question);
  const open = state === 'open';
  const yours = open && card.holder === 'you';
  const url = URL.parse(card.url);
  async function perform(label: string, commands: RuntimeSessionCommand[], then?: () => void) {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      for (const command of commands) await cards.request(command);
      then?.();
    } catch (failure) { setError(rpcErrorMessage(failure, label)); }
    finally { setBusy(false); }
  }
  const status = question.answer === TAKEOVER_ANSWERS.handedBack ? <Badge variant="dot" color="green">Handed back</Badge>
    : question.answer === TAKEOVER_ANSWERS.declined ? <Badge variant="dot" color="gray">Not now</Badge>
      : yours ? <Badge variant="dot" color="blue">You’re in control</Badge>
        : state === 'closed' && question.closed ? <Badge variant="dot" color="gray">{CLOSED_REASON[question.closed.reason]}</Badge> : null;
  return <section aria-label={`Take over · ${card.browser}`} data-takeover={open ? card.holder : state === 'closed' ? 'closed' : String(question.answer)} className={`relative w-full max-w-[520px] overflow-hidden border border-border bg-card ${shape.container}`}>
    <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3.5 text-[12px] text-muted-foreground sm:px-5 sm:pt-4">
      <span>The agent asks you to take over</span>
      {status}
    </div>
    <div className={`flex flex-col gap-2 px-4 sm:px-5 ${open ? 'pb-1' : 'pb-3'}`}>
      <div className="text-[14px] leading-relaxed text-foreground"><GitSpaceMarkdown>{question.prompt}</GitSpaceMarkdown></div>
      {open ? <TabPicture card={card} cards={cards} /> : null}
      <p className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground" title={card.title}>
        {chrome ? <Monitor01 className="shrink-0" width={13} height={13} /> : <Cloud01 className="shrink-0" width={13} height={13} />}
        <span className="shrink-0 text-foreground">{card.browser}</span>
        <span className="min-w-0 truncate">· {url ? `${url.host}${url.pathname === '/' ? '' : url.pathname}` : card.url}</span>
      </p>
      {yours ? <p className="text-caption text-muted-foreground">The agent is paused · it sees your changes when it resumes</p> : null}
      {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
    </div>
    {open ? <div className="px-4 pb-2 pt-1 sm:px-5">
      <div className="-mx-2 flex items-center justify-end gap-2 sm:-mx-3">
        {yours
          ? <>
              {chrome ? <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform('Focus in Chrome', [{ type: 'browserFocusTab', ...target }])}>Focus in Chrome</Button>
                : openResource ? <Button variant="ghost" size="sm" onClick={watch}>Watch</Button> : null}
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void perform('Resume agent', [{ type: 'browserResume', ...target }])}>Resume agent</Button>
            </>
          : <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform('Dismiss', [{ type: 'dismissQuestion', id: question.id }])}>Dismiss</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform(TAKEOVER_CHOICES.notNow, [{ type: 'answerAsk', id: question.id, answers: [{ id: question.id, selectedOptions: [TAKEOVER_CHOICES.notNow], customInput: null }] }])}>{TAKEOVER_CHOICES.notNow}</Button>
              {/* Chrome brings the tab you now hold to the front; the cloud browser has no window of yours, so the viewer shows its tab. */}
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void perform(TAKEOVER_CHOICES.takeOver, chrome ? [{ type: 'browserTakeOver', ...target }, { type: 'browserFocusTab', ...target }] : [{ type: 'browserTakeOver', ...target }], chrome ? undefined : watch)}>{TAKEOVER_CHOICES.takeOver}</Button>
            </>}
      </div>
    </div> : null}
  </section>;
}
