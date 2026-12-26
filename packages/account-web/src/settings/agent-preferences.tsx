// You › Agent preferences: a principal's own free text for agents (`settings.agent.*`), at most
// `AGENT_PREFERENCES_MAX_BYTES`, refused when it holds a secret-looking value (`agentPreferencesError`, the cloud's
// check too). A save names the revision it was opened at; when another save won, the page says so and keeps the text.
// "Settings for" a bot shows the bot's own, through `botRpcClient`.
import { AGENT_PREFERENCES_MAX_BYTES, agentPreferencesError, type AgentPreferences } from '@gitspace/protocol';
import { Button, useShape } from '@gitspace/ui';
import { isTaggedError } from 'result-rpc';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { rpcClient } from '../rpc-client.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { Callout, FlowError, Hint, refusalOf } from './team-kit.js';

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
export function MyAgentPreferences({ heading }: { heading: SettingsHeading }) {
  return <AgentPreferencesPage api={viewerApi} owner={null} heading={heading} />;
}

/** One text and its Save. `owner`: the bot's name when a manager edits a bot's; null for the viewer's own. */
export function AgentPreferencesPage({ api, owner, heading }: { api: AgentPreferencesApi; owner: string | null; heading: SettingsHeading }) {
  const shape = useShape();
  const [saved, setSaved] = useState<AgentPreferences | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const { line, said, failed } = useChangeLine((cause) => refusalOf(cause, 'Save the agent preferences'));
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
  // An Undo pressed later saves over the revision of that moment.
  const latest = useRef(saved);
  latest.current = saved;
  /** Saves `next`; false when another save won. */
  const keep = async (next: string): Promise<boolean> => {
    const answer = await api.set(latest.current?.revision ?? 0, next);
    if (answer.status === 'conflict') { setConflict(answer.actual); return false; }
    setSaved(answer.value);
    setText(answer.value.text);
    return true;
  };
  const bytes = new TextEncoder().encode(text).byteLength;
  const invalid = agentPreferencesError(text);
  const save = async (): Promise<void> => {
    if (saved === null) return;
    setBusy(true);
    try {
      if (await keep(text)) said(`${owner === null ? 'Your agents read' : `${owner}’s agents read`} this from ${owner === null ? 'your' : 'its'} next message.`, async () => { if (!await keep(saved.text)) throw new Error('Someone saved these preferences since. Nothing was put back.'); });
    } catch (cause) { failed(refusalOf(cause, 'Save the agent preferences')); }
    finally { setBusy(false); }
  };
  return <SettingsCanvas {...heading} line={line}><div className="flex max-w-3xl flex-col items-start gap-3">
    {conflict !== null ? <div className="w-full" data-agent-preferences-conflict=""><Callout warn title={`Someone saved ${owner === null ? 'your' : `${owner}’s`} preferences since you opened them.`} actions={<Button variant="tertiary" size="compact" onClick={() => void load()}>Load the saved text</Button>}>
      <span>They are at revision {conflict} now, and nothing of yours was saved. Copy your text if you need it, then load theirs.</span>
    </Callout></div> : null}
    <textarea aria-label="Agent preferences" rows={8} value={text} disabled={saved === null} spellCheck aria-invalid={invalid !== null || undefined}
      placeholder="Answer in short sentences."
      className={`${shape.input} w-full resize-y border border-border bg-surface-2 p-3 text-body text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50 focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]`}
      onChange={(event) => setText(event.currentTarget.value)} />
    <p data-agent-preferences-count="" className={`text-caption tabular-nums ${bytes > AGENT_PREFERENCES_MAX_BYTES ? 'text-destructive' : 'text-muted-foreground'}`}>
      {bytes.toLocaleString('en-US')} / {AGENT_PREFERENCES_MAX_BYTES.toLocaleString('en-US')} bytes{saved && saved.revision > 0 ? ` · revision ${saved.revision}` : ''}
    </p>
    {invalid !== null ? <FlowError>{invalid}</FlowError> : null}
    {error ? <FlowError>{error}</FlowError> : null}
    {saved === null && error === null ? <Hint>Loading…</Hint> : null}
    <Button variant="primary" loading={busy} disabled={busy || saved === null || invalid !== null || conflict !== null || text === saved.text} onClick={() => void save()}>Save changes</Button>
    <Hint>{owner === null ? 'Only you see and change them.' : `${owner}’s sponsor, Owners and Admins see and change them.`}</Hint>
  </div></SettingsCanvas>;
}
