// What a project's asks wait for: the reader's own value, typed in the row; an answer to somebody who has none; and, for
// somebody who said they have none, whoever they told.
import { secretAskReads } from '../account-secrets-rpc.js';
import type { NeedRow, NeedsSource } from './reader.js';

export const secretNeeds: NeedsSource = {
  part: 'secrets',
  async read(reader) {
    const { env, userId, viewer } = reader;
    const { askedOf, toldTo, read } = secretAskReads(env, userId, viewer);
    const all = await read();
    if (all === null) return [];
    const { team, asks } = all;
    const own = asks.filter((ask) => !ask.set.includes(viewer.principalId)).flatMap((ask): NeedRow[] => {
      const asked = askedOf(team, ask);
      if (!asked.wanted) return [];
      const { name, projectId, description } = ask;
      const to = asked.askedBy?.name ?? 'your Leads', mine = asked.askedBy?.principalId === viewer.principalId;
      const row = { id: `mine:${projectId}:${name}`, page: 'my-secrets', item: `mine:${projectId}:${name}`, projectIds: [projectId] } as const;
      if (asked.told !== null && asked.told.answer === null) return [{ ...row, since: asked.told.at, title: `Your ${name}`, text: `You told ${to} you have none.`, action: { label: 'Add it…', does: 'mine' }, waitsFor: to }];
      return [{
        ...row, title: `Add your ${name}`, text: `${/[.!?…]$/u.test(description.trim()) ? description.trim() : `${description.trim()}.`} Asked by ${mine ? 'you' : asked.askedBy?.name ?? 'a Lead'}. Until you add it, your work there uses a shared ${name}, if there is one.`,
        note: asked.told?.answer ? `${asked.told.answer.by} answered: “${asked.told.answer.text}”` : null,
        action: { label: 'Save', does: 'mine' }, more: mine ? null : { label: `I don’t have one: ask ${to}…`, does: 'none' }, ask: { projectId, name },
      }];
    });
    const told = toldTo(team, asks).map(({ projectId, name, person, note, at }): NeedRow => ({
      id: `none:${projectId}:${name}:${person.principalId}`, page: reader.pageOf('secrets'), item: `ask:${projectId}:${name}`, projectIds: [projectId], since: at,
      title: `${person.name} has no ${name}`, text: `${note ? '' : 'They left no note. '}They wait to hear where to get one, or that they don’t need it.`, note: note ? `“${note}”` : null,
      action: { label: 'Answer…', does: `answer:${person.principalId}` },
    }));
    return [...own, ...told];
  },
};
