// A project's asks (`secrets.asks.*`): the values it asks each holder for, each their own, set in You › My secrets.
// Every member sees them; its Leads (`secrets.rules`) add, describe and remove them. Removing one deletes every
// person's value for it.
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import type { SecretAsk } from '@gitspace/protocol/rpc-contract';
import { Field, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

export interface SecretAsksApi {
  list(projectId: string): Promise<readonly SecretAsk[]>;
  set(projectId: string, name: string, description: string): Promise<SecretAsk>;
  remove(projectId: string, name: string): Promise<void>;
}

type Draft = { name: string; description: string; editing: boolean };

/** `edits`: the viewer's project role edits secret rules there (a Lead; an Owner leads every project). */
export function SecretAsksSection({ projectId, projectName, edits, api }: { projectId: string; projectName: string; edits: boolean; api: SecretAsksApi }) {
  const [asks, setAsks] = useState<readonly SecretAsk[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async (): Promise<void> => {
    try { setAsks(await api.list(projectId)); setError(null); }
    catch (cause) { setError(refusalOf(cause, 'Read what the project asks')); }
  };
  useEffect(() => { setAsks(null); void refresh(); }, [projectId, api]);
  const remove = async (ask: SecretAsk): Promise<void> => {
    if (!window.confirm(`Stop asking ${projectName}’s holders for ${ask.name}? Every person’s ${ask.name} is deleted.`)) return;
    setBusy(true);
    try { await api.remove(projectId, ask.name); await refresh(); }
    catch (cause) { setError(refusalOf(cause, 'Remove the ask')); }
    finally { setBusy(false); }
  };
  return <section className="flex flex-col gap-3" aria-label="Asked of each holder">
    <div className="flex items-center justify-between gap-3"><h3 className="text-body font-semibold">{projectName} · asked of each holder</h3>
      {edits ? <Button variant="secondary" disabled={busy} onClick={() => setDraft({ name: '', description: '', editing: false })}>Ask holders for a value</Button> : null}</div>
    <p className="text-body text-muted-foreground">Values {projectName} asks every holder for, each their own, set in You › My secrets. A holder’s value is used instead of the project’s or the team’s secret of the same name, only in workspaces they hold and for their own runs. Each starts under the rule Leads and Engineers, only while holding; a holder may narrow it for their own value. {edits ? '' : 'Leads add and remove asks.'}</p>
    {error && draft === null ? <FlowError>{error}</FlowError> : null}
    {asks === null ? <Hint>Loading…</Hint> : asks.length ? <Table>
      <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>What it is</TableHead><TableHead>Set by</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
      <TableBody>{asks.map((ask, index) => <TableRow key={ask.name} index={index}>
        <TableCell><code className="font-mono font-medium">{ask.name}</code></TableCell>
        <TableCell>{ask.description}</TableCell>
        <TableCell><span className="tabular-nums text-caption">{ask.filled === 1 ? '1 person' : `${ask.filled} people`}</span></TableCell>
        <TableCell>{edits ? <div className="flex justify-end gap-1">
          <Button variant="ghost" disabled={busy} onClick={() => setDraft({ name: ask.name, description: ask.description, editing: true })}>Edit</Button>
          <Button variant="ghost" disabled={busy} aria-label={`Stop asking for ${ask.name}`} onClick={() => void remove(ask)}>Remove</Button>
        </div> : null}</TableCell>
      </TableRow>)}</TableBody>
    </Table> : <p className="text-caption text-muted-foreground">{projectName} asks holders for nothing.</p>}
    {draft ? <AskDialog draft={draft} projectName={projectName} onClose={() => setDraft(null)}
      send={async (name, description) => { await api.set(projectId, name, description); await refresh(); }} /> : null}
  </section>;
}

function AskDialog({ draft, projectName, send, onClose }: { draft: Draft; projectName: string; send(name: string, description: string): Promise<void>; onClose(): void }) {
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    if (!name.trim() || !description.trim()) { setError('Name the value and say what each holder sets.'); return; }
    setBusy(true);
    try { await send(name.trim(), description.trim()); onClose(); }
    catch (cause) { setError(refusalOf(cause, 'Save the ask')); setBusy(false); }
  };
  return <FlowDialog id="secret-ask" title={draft.editing ? `What ${projectName} asks as ${draft.name}` : `Ask ${projectName}’s holders for a value`} description="Each holder sets their own in You › My secrets; nobody else sees it." onClose={onClose}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save</Button></>}>
    {draft.editing ? null : <Field label="Name" value={name} onChange={setName} placeholder="FIGMA_TOKEN" hint="An environment variable name: uppercase letters, digits and underscores." />}
    <Field label="What each holder sets" value={description} onChange={setDescription} placeholder="Your Figma personal access token" onEnter={() => void save()} />
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
