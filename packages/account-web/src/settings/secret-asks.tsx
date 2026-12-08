// A project's asks (`secrets.asks.*`): the values it asks each holder for, each their own, set in Settings › Secrets & values, Yours.
// Every member sees them and their rule; its Leads (`secrets.rules`) add, describe and remove them and change their rule
// (Edit rule, with a passkey). Removing one deletes every person's value for it.
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import type { SecretAsk } from '@gitspace/protocol/rpc-contract';
import { ruleLine, secretRuleSubject, SecretRuleSchema, type SecretNames, type SecretRule } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { EditRuleDialog } from './secret-rules.js';
import { Field, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

export interface SecretAsksApi {
  list(projectId: string): Promise<readonly SecretAsk[]>;
  set(projectId: string, name: string, description: string): Promise<SecretAsk>;
  remove(projectId: string, name: string): Promise<void>;
  /** Changes the project's rule for an ask; `proof` is the `secret.rule.set` step-up naming it. */
  setRule(projectId: string, name: string, rule: SecretRule, proof: string | null): Promise<{ ask: SecretAsk; cleared: number }>;
}

type Draft = { name: string; description: string; editing: boolean };

/** `edits`: the viewer's project role edits secret rules there (a Lead; an Owner leads every project). `canForbid`:
 * they are an Owner or Admin, who forbid or allow the cleared shell. */
export function SecretAsksSection({ projectId, projectName, edits, api, roles, names, canForbid }: {
  projectId: string; projectName: string; edits: boolean; api: SecretAsksApi; roles: readonly { roleId: string; name: string }[]; names: SecretNames; canForbid: boolean;
}) {
  const [asks, setAsks] = useState<readonly SecretAsk[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [ruleOf, setRuleOf] = useState<SecretAsk | null>(null);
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
    <p className="text-body text-muted-foreground">Values {projectName} asks every holder for, each their own, set in Settings › Secrets & values, Yours. A holder’s value is used instead of the project’s or the team’s secret of the same name, only in workspaces they hold and for their own runs, under the ask’s rule; a holder may narrow it for their own value. Each starts under the rule Leads and Engineers, only while holding. {edits ? 'Edit rule changes it, as browser autofill on named sites.' : 'Leads add and remove asks and change their rule.'}</p>
    {error && draft === null ? <FlowError>{error}</FlowError> : null}
    {asks === null ? <Hint>Loading…</Hint> : asks.length ? <Table>
      <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>What it is</TableHead><TableHead>Rule</TableHead><TableHead>Set by</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
      <TableBody>{asks.map((ask, index) => <TableRow key={ask.name} index={index}>
        <TableCell><code className="font-mono font-medium">{ask.name}</code></TableCell>
        <TableCell>{ask.description}</TableCell>
        <TableCell><span data-ask-rule={ask.name} className="text-caption">{ruleLine(secretRuleSubject({ scope: 'project', projectId, name: ask.name }), SecretRuleSchema.parse(ask.rule), names)}</span></TableCell>
        <TableCell><span className="tabular-nums text-caption">{ask.filled === 1 ? '1 person' : `${ask.filled} people`}</span></TableCell>
        <TableCell>{edits ? <div className="flex justify-end gap-1">
          <Button variant="ghost" disabled={busy} onClick={() => setDraft({ name: ask.name, description: ask.description, editing: true })}>Edit</Button>
          <Button variant="ghost" disabled={busy} aria-label={`Edit the rule for ${ask.name}`} onClick={() => setRuleOf(ask)}>Edit rule</Button>
          <Button variant="ghost" disabled={busy} aria-label={`Stop asking for ${ask.name}`} onClick={() => void remove(ask)}>Remove</Button>
        </div> : null}</TableCell>
      </TableRow>)}</TableBody>
    </Table> : <p className="text-caption text-muted-foreground">{projectName} asks holders for nothing.</p>}
    {draft ? <AskDialog draft={draft} projectName={projectName} onClose={() => setDraft(null)}
      send={async (name, description) => { await api.set(projectId, name, description); await refresh(); }} /> : null}
    {ruleOf ? <EditRuleDialog target={{ scope: 'project', projectId, name: ruleOf.name }} where={`Asked of each holder in ${projectName}`} rule={ruleOf.rule}
      projects={[{ id: projectId, name: projectName }]} roles={roles} names={names} canForbid={canForbid}
      stepUp={(change) => change.kind === 'rule' ? procedureStepUp('secrets.asks.rule.set', { projectId, name: ruleOf.name, rule: change.rule })?.action ?? null : null}
      send={async (change, proof) => {
        if (change.kind !== 'rule') throw new Error('An ask’s rule changes as a whole rule');
        return (await api.setRule(projectId, ruleOf.name, change.rule, proof)).ask;
      }}
      onSaved={() => void refresh()} onClose={() => setRuleOf(null)} /> : null}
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
  return <FlowDialog id="secret-ask" title={draft.editing ? `What ${projectName} asks as ${draft.name}` : `Ask ${projectName}’s holders for a value`} description="Each holder sets their own in Settings › Secrets & values, Yours; nobody else sees it." onClose={onClose}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save</Button></>}>
    {draft.editing ? null : <Field label="Name" value={name} onChange={setName} placeholder="FIGMA_TOKEN" hint="An environment variable name: uppercase letters, digits and underscores." />}
    <Field label="What each holder sets" value={description} onChange={setDescription} placeholder="Your Figma personal access token" onEnter={() => void save()} />
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
