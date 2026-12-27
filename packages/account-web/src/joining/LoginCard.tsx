// Over the composer of a chat whose run ended because nothing it may use is connected, or the viewer's own sign-in was
// refused: connecting it there, or asking the team to. The message they sent is kept, and runs as soon as one is
// connected, whoever connects it.
import type { SettingsNeed } from '@gitspace/protocol/needs-you';
import { Button, useShape } from '@gitspace/ui';
import { useEffect, useMemo, useRef } from 'react';
import { needIn, needUrl, useSettingsNeeds } from '../settings/needs.js';
import { AskTheTeam, OwnProviders } from '../settings/own-providers.js';
import { navigateProductUrl } from '../routes.js';
import { useViewer } from '../SynchronizationProvider.js';

/** The viewer's Needs you row that says why nothing ran in `projectId`. `failure`: how the newest run there ended, null
 * for one that didn't fail. A refused sign-in is the cause only where the run says so: another account may have run it. */
export function useLoginNeed(projectId: string, failure: string | null) {
  const { rows } = useSettingsNeeds();
  if (failure === null) return null;
  const here = rows.filter((need) => needIn(need, projectId));
  return here.find(({ id }) => id.startsWith('connect:')) ?? (/could be used|sign(?:ed)? (?:it )?in/iu.test(failure) ? here.find(({ id, page }) => id.startsWith('account:') && page === 'my-inference') : undefined) ?? null;
}

/** `failure`: see `useLoginNeed`. `onContinue`: runs it again. */
export function LoginCard({ projectId, projectName, failure, onContinue }: { projectId: string; projectName: string; failure: string | null; onContinue(): void }) {
  const need = useLoginNeed(projectId, failure);
  // Runs it again once, when what this card asked for is there.
  const shown = useRef(false), go = useRef(onContinue);
  go.current = onContinue;
  useEffect(() => {
    if (need !== null) shown.current = true;
    else if (shown.current) { shown.current = false; if (failure !== null) go.current(); }
  }, [need, failure]);
  return need === null ? null : <Card need={need} projectId={projectId} projectName={projectName} />;
}
function Card({ need, projectId, projectName }: { need: SettingsNeed; projectId: string; projectName: string }) {
  const viewer = useViewer(), shape = useShape(), projects = useMemo(() => [{ id: projectId, name: projectName }], [projectId, projectName]);
  const mine = need.page === 'my-inference', again = need.id.startsWith('account:');
  return <section aria-label="Connect a provider" data-login-card="" className={`${shape.container} pointer-events-auto mb-2 flex max-h-[55dvh] flex-col gap-3 overflow-y-auto bg-surface-3 p-4 shadow-surface-3`}>
    <div className="flex flex-col gap-0.5"><h3 className="text-body font-semibold text-foreground">{again ? 'Your login ended' : 'Your agent has no login yet'}</h3>
      <p className="text-caption text-muted-foreground">{again ? 'Sign in again, and it goes on with your message.' : mine ? 'It thinks with your Claude or ChatGPT. Your message is kept, and it starts as soon as one is connected.' : 'Connect one for the team. The message is kept, and it starts as soon as one is connected.'}</p></div>
    {mine ? <OwnProviders projects={projects} /> : <div><Button variant="primary" size="compact" onClick={() => navigateProductUrl(needUrl(need, need.action.does))}>Connect for the team</Button></div>}
    {mine && !again ? <AskTheTeam owner={viewer?.owner.name ?? 'an Owner'} asked={false} /> : null}
  </section>;
}
