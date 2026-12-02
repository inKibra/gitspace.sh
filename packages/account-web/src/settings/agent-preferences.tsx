// You › Agent preferences: a principal's own free text for agents (`settings.agent.*`), at most
// `AGENT_PREFERENCES_MAX_BYTES`, refused when it holds a secret-looking value (`agentPreferencesError`, the cloud's
// check too). A save names the revision it was opened at; when another save won, the page says so and keeps the text.
// "Settings for" a bot shows the bot's own, through `botRpcClient`.
import { AGENT_PREFERENCES_MAX_BYTES, agentPreferencesError, type AgentPreferences } from '@gitspace/protocol';
import { Button, useShape } from '@gitspace/ui';
import { isTaggedError } from 'result-rpc';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { rpcClient } from '../rpc-client.js';
import { FlowError, Hint, refusalOf, Section } from './team-kit.js';

/** A save's answer: saved, or `conflict` with the revision another save made. A refusal throws. */
export type AgentPreferencesSave = { status: 'saved'; value: AgentPreferences } | { status: 'conflict'; actual: number };
export interface AgentPreferencesApi {
  get(): Promise<AgentPreferences>;
  set(expectedRevision: number, text: string): Promise<AgentPreferencesSave>;
}

const Conflict = z.object({ resource: z.literal('agent-preferences'), actual: z.number() });
/** The preferences of whoever `client` calls as: the viewer, or a bot through `botRpcClient`. */
export function agentPreferencesApi(client: typeof rpcClient): AgentPreferencesApi {
  return {
    async get() {
      const read = await client.settings.agent.get({});
      if (read.status === 'error') throw read.error;
      return read.value;
    },
    async set(expectedRevision, text) {
      const saved = await client.settings.agent.set({ expectedRevision, text });
      if (saved.status === 'ok') return { status: 'saved', value: saved.value };
      const conflict = Conflict.safeParse(isTaggedError(saved.error) ? saved.error.data : null);
      if (conflict.success) return { status: 'conflict', actual: conflict.data.actual };
      throw saved.error;
    },
  };
}

const viewerApi = agentPreferencesApi(rpcClient);
/** The Settings page: the viewer's own agent preferences. */
export function MyAgentPreferences() {
  return <AgentPreferencesEditor api={viewerApi} owner={null} />;
}

/** The editor. `owner`: the bot's name when a manager edits a bot's; null for the viewer's own. */
export function AgentPreferencesEditor({ api, owner }: { api: AgentPreferencesApi; owner: string | null }) {
  const shape = useShape();
  const [saved, setSaved] = useState<AgentPreferences | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = async (): Promise<void> => {
    try {
      const read = await api.get();
      setSaved(read);
      setText(read.text);
      setConflict(null);
      setError(null);
    } catch (cause) { setError(refusalOf(cause, 'Read the agent preferences')); }
  };
  useEffect(() => { void load(); }, [api]);
  const bytes = new TextEncoder().encode(text).byteLength;
  const invalid = agentPreferencesError(text);
  const save = async (): Promise<void> => {
    if (saved === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const answer = await api.set(saved.revision, text);
      if (answer.status === 'conflict') setConflict(answer.actual);
      else { setSaved(answer.value); setText(answer.value.text); setNotice(`Saved as revision ${answer.value.revision}`); }
    } catch (cause) { setError(refusalOf(cause, 'Save the agent preferences')); }
    finally { setBusy(false); }
  };
  const whose = owner === null ? 'your' : `${owner}’s`;
  return <Section title="Preferences" description={owner === null ? 'Only you see and change them.' : `${owner}’s sponsor, Owners and Admins see and change them.`}
    actions={<Button variant="primary" loading={busy} disabled={busy || saved === null || invalid !== null || conflict !== null || text === saved.text} onClick={() => void save()}>Save changes</Button>}>
    <textarea aria-label="Agent preferences" rows={12} value={text} disabled={saved === null} spellCheck
      placeholder={'Answer tersely.\nAsk before renaming files.'}
      className={`${shape.input} w-full max-w-3xl resize-y border border-border bg-surface-2 p-3 text-body text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50 focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]`}
      onChange={(event) => { setText(event.currentTarget.value); setNotice(null); }} />
    <p data-agent-preferences-count="" className={`text-caption tabular-nums ${bytes > AGENT_PREFERENCES_MAX_BYTES ? 'text-destructive' : 'text-muted-foreground'}`}>
      {bytes.toLocaleString('en-US')} / {AGENT_PREFERENCES_MAX_BYTES.toLocaleString('en-US')} bytes{saved && saved.revision > 0 ? ` · revision ${saved.revision}` : ''}
    </p>
    {invalid !== null ? <FlowError>{invalid}</FlowError> : null}
    {conflict !== null ? <div role="alert" data-agent-preferences-conflict="" className="flex max-w-3xl flex-wrap items-center gap-3">
      <p className="text-caption text-destructive">Someone saved {whose} preferences since you opened them (now revision {conflict}). Nothing was saved. Copy your text if you need it, then load theirs.</p>
      <Button variant="secondary" size="sm" onClick={() => void load()}>Load the saved text</Button>
    </div> : null}
    {error ? <FlowError>{error}</FlowError> : null}
    {notice ? <p role="status" className="text-caption text-foreground">{notice}</p> : null}
    {saved === null && error === null ? <Hint>Loading…</Hint> : null}
  </Section>;
}
