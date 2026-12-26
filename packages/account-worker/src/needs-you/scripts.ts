// Approved scripts that wait for the reader, one row a version: what somebody asks them about it, that their own agent is
// stuck on it, or that they may approve it, in that order. Who may see a waiting version was settled when `items` was
// read; what people asked each other is read only while one waits.
import type { ScriptAsk } from '@gitspace/protocol/approved-scripts';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { scriptReads } from '../account-scripts-rpc.js';
import { acrossRelease } from '../release-worker.js';
import { joined, type NeedRow, type NeedsSource } from './reader.js';

export function scriptNeeds(items: readonly NeedsYouItem[]): NeedsSource {
  return {
    part: 'scripts',
    async read(reader) {
      const waiting = items.filter((item) => item.kind === 'script');
      if (waiting.length === 0) return [];
      const { env, userId, viewer, people } = reader;
      const reads = scriptReads(env, userId, viewer);
      const { asks, stuck } = await acrossRelease(async () => reads.waits(people, (await reads.visibleScripts(people)).filter(({ id }) => waiting.some(({ script }) => script.scriptId === id))));
      const names = (of: ScriptAsk['to'], word: 'and' | 'or' = 'and') => joined(of.map(({ name }) => name), word);
      return waiting.map(({ script, projectId, since }): NeedRow => {
        const { scriptId, n, name, by } = script;
        const own = by.principalId === viewer.principalId, version = n > 1 ? ` v${n}` : '';
        const about = asks.filter((ask) => ask.scriptId === scriptId && ask.n === n), sent = about.filter(({ from }) => from.principalId === viewer.principalId);
        const asked = about.find(({ state, from }) => state === 'open' && from.principalId !== viewer.principalId), block = stuck.find((entry) => entry.scriptId === scriptId && entry.n === n);
        const row = { id: `script:${scriptId}@${n}`, page: reader.pageOf('scripts', script.scope === 'personal' ? by.principalId : null), item: scriptId, projectIds: [projectId], since };
        if (asked) {
          const { kind, from, note } = asked, place = asked.workspaceName === null ? '' : ` in ${asked.workspaceName}`, quote = note === null ? null : `“${note}”`;
          if (kind === 'check') return { ...row, since: asked.at, note: quote, title: `Check ${name}${version} for ${from.name}`, text: 'They decide after you answer.', action: { label: 'Review…', does: 'read' } };
          if (kind === 'help') return { ...row, since: asked.at, note: quote, title: `${from.name}’s agent is stuck on ${name}`, text: `Their agent${place} can’t go on until somebody approves it. ${from.name} asks you to.`, action: { label: 'Review…', does: 'read' }, more: { label: 'Say no…', does: 'refuse' } };
          return { ...row, since: asked.at, note: quote, title: `${from.name} has no ${asked.about ?? 'value'} for ${name}`, text: 'They wait to hear where to get one.', action: { label: 'Say where to get it…', does: 'where' }, more: { label: 'You can’t help…', does: 'refuse' } };
        }
        if (block) {
          const last = sent.find(({ kind }) => kind === 'help'), title = `Your agent is stuck on ${name}`;
          if (last?.state === 'open') return { ...row, since: last.at, title, text: `You asked ${names(last.to)}. Your agent waits until then.`, action: { label: 'Open the script', does: 'read' }, waitsFor: names(last.to) };
          return {
            ...row, title, text: `It ${block.why}.`, note: last?.state === 'no' && last.answer !== null ? `${last.by?.name ?? names(last.to)} said no: “${last.answer}”` : null,
            action: block.helpers.length ? { label: `Ask ${block.helpers.length > 2 ? 'for help' : names(block.helpers, 'or')}…`, does: 'help' } : { label: 'Open the script', does: 'read' },
          };
        }
        const answered = sent.find(({ state }) => state !== 'open'), who = answered?.by?.name ?? (answered ? names(answered.to) : '');
        return {
          ...row, title: `Approve ${name}${version}`, text: script.refusal ?? `${own ? 'Your agent' : `${by.name}’s agent`} is waiting for this, and can’t go on without it.`,
          note: answered === undefined ? null : answered.kind === 'check' ? answered.state === 'yes' ? `${who} checked it: it looks right.` : `${who} found a problem: “${answered.answer ?? ''}”` : `${who} answered about ${answered.about ?? 'it'}: “${answered.answer ?? ''}”`,
          action: { label: 'Review…', does: 'read' },
        };
      });
    },
  };
}
