import type { MessageAuthor } from '@gitspace/blocks';
import { Tooltip } from '@gitspace/ui';
import { Cube01 } from '@untitledui/icons';
import { initials, useHandle } from '../handle.js';

/** Who wrote a message to the agent: their initials, or an agent's cube; on hover their name, and the app they wrote it
 * in when that wasn't GitSpace. Nothing where the account's people aren't known, as on a shared page. */
export function AuthorFace({ by }: { by: MessageAuthor }) {
  const handle = useHandle();
  if (!handle) return null;
  const person = by.kind === 'person' ? by : null, you = person?.principalId === handle.principalId;
  const name = person === null ? 'Another agent' : you && handle.viewerName !== null ? handle.viewerName : handle.nameOf(person.principalId);
  const said = `${name}${you && handle.viewerName !== null ? ' (you)' : ''}${person?.via ? `, through ${person.via}` : ''}`;
  return <Tooltip content={said} side="top">
    <span role="img" aria-label={`Written by ${said}`} data-message-author={person?.principalId ?? 'agent'} className="inline-flex size-5 shrink-0 cursor-default items-center justify-center rounded-full bg-muted-foreground text-[9px] font-semibold text-background">
      {person === null ? <Cube01 width={11} height={11} strokeWidth={1.75} aria-hidden /> : initials(name)}
    </span>
  </Tooltip>;
}
