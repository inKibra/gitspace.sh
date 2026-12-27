import type { ReviewDecision, WorkspaceReview } from '@gitspace/protocol/rpc-contract';

/** "Theo", "Theo and Mina", "Theo, Mina and Sam", by first names. */
export function firstNames(people: readonly { name: string }[]): string {
  const names = people.map(({ name }) => name.split(/\s+/u)[0] ?? name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}
export function filesOf(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

/** What `by` asks of somebody. `toLook`: files they still have to look at; `again`: they said something of an earlier
 * version, so those are the files that changed since. */
export function reviewAsks(by: { name: string }, { toLook, again }: { toLook: number; again: boolean }): string {
  const who = firstNames([by]);
  return !again ? `${who} asks you to look at ${filesOf(toLook)}` : toLook ? `${who} asks you again: ${filesOf(toLook)} changed` : `${who} asks you to look again`;
}

/** Whose LGTM a line of CODEOWNERS wants, and for what: "you or Ines for *.css (2 files)" to `me`. */
export function needWords({ people, outside, byLead, pattern, fileCount }: WorkspaceReview['needs'][number], me: string): string {
  const who = byLead ? 'a Lead' : people.length ? people.map((person) => person.principalId === me ? 'you' : firstNames([person])).join(' or ') : `somebody for ${outside.join(' or ')}`;
  return `${who}${byLead || people.length ? ' for' : ','} ${pattern} (${filesOf(fileCount)})`;
}

/** Where a review stands, for whoever isn't asked themself: who wants changes, else who still has to look, else who said
 * LGTM. Null when nobody is asked and nobody said anything. */
export function reviewStands(people: readonly { name: string; said: ReviewDecision | null }[]): string | null {
  const by = Map.groupBy(people, ({ said }) => said), changes = by.get('changes'), waiting = by.get(null), lgtm = by.get('lgtm');
  return changes ? `${firstNames(changes)} ${changes.length === 1 ? 'wants' : 'want'} changes` : waiting ? `Waits for ${firstNames(waiting)}` : lgtm ? `LGTM from ${firstNames(lgtm)}` : null;
}
