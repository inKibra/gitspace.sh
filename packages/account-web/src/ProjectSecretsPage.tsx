import type { AccountSecretMetadata, ConfigurationValuesView, ListedAccountSecret, ListedProjectSecret, SecretRuleView } from '@gitspace/protocol/rpc-contract';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, Switch, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TabsSubtlePanel } from '@gitspace/ui';
import type { SecretNames, SecretRuleTarget } from '@gitspace/protocol/secret-rules';
import { procedureStepUp, whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState, PageCanvas, PageHeader } from './GitSpaceShell.js';
import { invalidatesRead } from './useRetainedRead.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useToasts } from './toasts.js';
import { EditRuleDialog, ForbidShellDialog, RuleSummary, type SecretRuleChange } from './settings/secret-rules.js';
import { SecretAsksSection, type SecretAsksApi } from './settings/secret-asks.js';
import { ScopeTabs, useSettingsScope } from './settings/scope.js';

type WriteTarget = { scope: 'global' } | { scope: 'project'; projectId: string };
type EntryDraft = { kind: 'secret' | 'value'; target: WriteTarget; name: string; value: string; replacing: boolean };
type RuleDialog = { kind: 'edit' | 'forbid'; target: SecretRuleTarget; view: SecretRuleView };
export interface ProjectSecretsProps {
  /** The header's kicker: the group whose page this is (the team's name in Settings, the project's in its settings). */
  kicker: string;
  /** Settings › Secrets & values' Yours side: the viewer's own values (My secrets). Absent, the page has no Team | Yours. */
  own?: ReactNode;
  projects: readonly { id: string; name: string }[];
  /** Who is looking: their account role, and whether their project role edits secret rules in a project. */
  access: { accountRole: AccountRole; editsRulesIn(projectId: string): boolean };
  listAccount(): Promise<readonly ListedAccountSecret[]>;
  putAccount(name: string, value: string): Promise<AccountSecretMetadata>;
  deleteAccount(name: string): Promise<void>;
  grant(name: string, projectId: string, projectSpaceEnabled: boolean, workspacesEnabled: boolean): Promise<AccountSecretMetadata>;
  revoke(name: string, projectId: string): Promise<AccountSecretMetadata>;
  list(projectId: string): Promise<readonly ListedProjectSecret[]>;
  put(projectId: string, name: string, value: string): Promise<Omit<ListedProjectSecret, 'rule'>>;
  delete(projectId: string, name: string): Promise<void>;
  listValues(projectId?: string): Promise<ConfigurationValuesView>;
  putValue(target: WriteTarget, name: string, value: string): Promise<void>;
  deleteValue(target: WriteTarget, name: string): Promise<void>;
  listProjectRoles(): Promise<readonly { roleId: string; name: string }[]>;
  /** Changes a secret's rule; `proof` is the `secret.rule.set` step-up. */
  setRule(target: SecretRuleTarget, change: SecretRuleChange, proof: string | null): Promise<SecretRuleView>;
  /** What a project asks each holder for. */
  asks: SecretAsksApi;
}

export function ProjectSecretsPage(props: ProjectSecretsProps) {
  // Team | Yours, as on Machines: those who manage the team's secrets open on Team, everyone else on their own values.
  const { scope, choose } = useSettingsScope(whyAccount(props.access.accountRole, 'account.credentials') === null);
  const [projectId, setProjectId] = useState('');
  const [accountSecrets, setAccountSecrets] = useState<readonly ListedAccountSecret[]>([]);
  const [projectSecrets, setProjectSecrets] = useState<readonly ListedProjectSecret[]>([]);
  const [roles, setRoles] = useState<readonly { roleId: string; name: string }[]>([]);
  const [ruleDialog, setRuleDialog] = useState<RuleDialog | null>(null);
  const [values, setValues] = useState<ConfigurationValuesView>({ global: {}, project: {} });
  const [draft, setDraft] = useState<EntryDraft | null>(null);
  const [grantName, setGrantName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const refreshVersion = useRef(0);
  const project = props.projects.find((candidate) => candidate.id === projectId);
  const targetLabel = (target: WriteTarget): string => target.scope === 'global' ? 'Team' : props.projects.find((candidate) => candidate.id === target.projectId)?.name ?? target.projectId;
  const refresh = async (): Promise<void> => {
    const version = ++refreshVersion.current;
    setLoading(true);
    const [account, secrets, nextValues, nextRoles] = await Promise.allSettled([props.listAccount(), projectId ? props.list(projectId) : Promise.resolve([]), props.listValues(projectId || undefined), props.listProjectRoles()]);
    if (version !== refreshVersion.current) return;
    if (account.status === 'fulfilled') setAccountSecrets(account.value);
    else if (invalidatesRead(account.reason)) { setAccountSecrets([]); setGrantName(null); setDraft(null); }
    if (secrets.status === 'fulfilled') setProjectSecrets(secrets.value);
    else if (invalidatesRead(secrets.reason)) { setProjectSecrets([]); setDraft(null); }
    if (nextValues.status === 'fulfilled') setValues(nextValues.value);
    else if (invalidatesRead(nextValues.reason)) { setValues({ global: {}, project: {} }); setDraft(null); }
    if (nextRoles.status === 'fulfilled') setRoles(nextRoles.value);
    const failures = [account, secrets, nextValues, nextRoles].flatMap((result) => result.status === 'rejected' ? [rpcErrorMessage(result.reason, 'Read project configuration')] : []);
    setError(failures.join(' · ') || null);
    setLoading(false);
  };
  useEffect(() => {
    setError(null);
    setProjectSecrets([]);
    setValues((current) => ({ global: current.global, project: {} }));
    void refresh();
    return () => { refreshVersion.current += 1; };
  }, [projectId, props.listAccount, props.list, props.listValues, props.listProjectRoles]);
  const mutate = async (action: () => Promise<void>): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    try { await action(); }
    catch (cause) { setError(rpcErrorMessage(cause, 'Update project configuration')); }
    finally { busy.current = false; setSaving(false); }
  };
  const openEditor = (kind: EntryDraft['kind'], target: WriteTarget, name = '', value = ''): void => {
    setError(null);
    setDraft({ kind, target, name, value, replacing: name.length > 0 });
  };
  const save = async (): Promise<void> => {
    if (!draft || !draft.name.trim() || (draft.kind === 'secret' && !draft.value)) return;
    const entry = draft;
    await mutate(async () => {
      const name = entry.name.trim();
      if (entry.kind === 'value') await props.putValue(entry.target, name, entry.value);
      else if (entry.target.scope === 'global') await props.putAccount(name, entry.value);
      else await props.put(entry.target.projectId, name, entry.value);
      setDraft(null);
      await refresh();
    });
  };
  const remove = (kind: EntryDraft['kind'], target: WriteTarget, name: string): void => {
    if (!window.confirm(`Delete ${kind} ${name} from ${targetLabel(target)}?`)) return;
    void mutate(async () => {
      if (kind === 'value') await props.deleteValue(target, name);
      else if (target.scope === 'global') await props.deleteAccount(name);
      else await props.delete(target.projectId, name);
      await refresh();
    });
  };
  const grantSecret = accountSecrets.find((secret) => secret.name === grantName);
  const updateGrant = (id: string, projectSpaceEnabled: boolean, workspacesEnabled: boolean): void => {
    if (!grantSecret) return;
    void mutate(async () => {
      await props.grant(grantSecret.name, id, projectSpaceEnabled, workspacesEnabled);
      await refresh();
    });
  };
  const canForbid = whyAccount(props.access.accountRole, 'account.credentials') === null;
  // The team's secrets and values are written by those who manage team secrets; everyone else sees them read-only.
  const writes = (target: WriteTarget): boolean => target.scope !== 'global' || canForbid;
  const names: SecretNames = {
    person: (id) => id,
    project: (id) => props.projects.find((candidate) => candidate.id === id)?.name ?? id,
    projectRole: (id) => roles.find((role) => role.roleId === id)?.name ?? id,
  };
  // The open dialog shows the same error inline.
  useToasts([error && draft === null && grantSecret === undefined ? { key: `project-secrets:${error}`, tone: 'error', message: error, onDismiss: () => setError(null) } : null]);
  const secretTable = (secrets: readonly (ListedProjectSecret | ListedAccountSecret)[], target: WriteTarget) => <Table>
    <TableHeader><TableRow><TableHead>Secret</TableHead><TableHead>Access</TableHead><TableHead>Rule</TableHead><TableHead>Updated</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
    <TableBody>{secrets.map((secret, index) => {
      const rule: SecretRuleTarget = target.scope === 'global' ? { scope: 'team', name: secret.name } : { scope: 'project', projectId: target.projectId, name: secret.name };
      // A team secret's rule is Owners' and Admins'; a project secret's its Leads', while an Owner or Admin who isn't
      // its Lead may forbid or allow its shell.
      const edits = rule.scope === 'team' ? canForbid : props.access.editsRulesIn(rule.projectId);
      return <TableRow key={secret.name} index={index}>
        <TableCell><code className="font-mono font-medium">{secret.name}</code></TableCell>
        <TableCell>{'grants' in secret ? <Badge color={secret.grants.length ? 'blue' : 'gray'}>{secret.grants.length} project grants</Badge> : <Badge color="green">Project override</Badge>}</TableCell>
        <TableCell><RuleSummary target={rule} view={secret.rule} names={names} /></TableCell>
        <TableCell><span className="tabular-nums text-caption">{new Date(secret.updatedAt).toLocaleString()} · revision {secret.revision}</span></TableCell>
        <TableCell><div className="flex justify-end gap-1">
          {edits ? <Button variant="ghost" disabled={saving} aria-label={`Edit rule for ${secret.name}`} onClick={() => setRuleDialog({ kind: 'edit', target: rule, view: secret.rule })}>Edit rule</Button>
            : canForbid ? <Button variant="ghost" disabled={saving} onClick={() => setRuleDialog({ kind: 'forbid', target: rule, view: secret.rule })}>{secret.rule.rule.shellForbidden ? 'Allow shell' : 'Forbid shell'}</Button> : null}
          {writes(target) ? <>{'grants' in secret ? <Button variant="ghost" disabled={saving} onClick={() => { setError(null); setGrantName(secret.name); }}>Manage grants</Button> : null}<Button variant="ghost" disabled={saving} onClick={() => openEditor('secret', target, secret.name)}>Replace</Button><Button variant="ghost" disabled={saving} aria-label={`Delete ${target.scope} secret ${secret.name}`} onClick={() => remove('secret', target, secret.name)}>Delete</Button></> : null}</div></TableCell>
      </TableRow>;
    })}</TableBody>
  </Table>;
  const valuesSection = (target: WriteTarget) => {
    const entries = Object.entries(values[target.scope]);
    return <section className="flex flex-col gap-3" aria-label={`${targetLabel(target)} values`}>
      <div className="flex items-center justify-between gap-3"><h2 className="text-subtitle font-semibold">{target.scope === 'global' ? 'Team values' : 'Project values'}</h2>{writes(target) ? <Button variant="secondary" disabled={saving} onClick={() => openEditor('value', target)}>Add {target.scope === 'global' ? 'team' : 'project'} value</Button> : null}</div>
      <p className="text-body text-muted-foreground">{target.scope === 'global' ? 'Visible, non-sensitive defaults inherited by every project.' : 'Visible overrides inherited by this project’s workspaces. Workspace overrides take precedence.'}</p>
      {entries.length ? <Table><TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Value</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader><TableBody>{entries.map(([name, value], index) => <TableRow key={name} index={index}><TableCell><code>{name}</code></TableCell><TableCell><code className="break-all">{value}</code>{target.scope === 'project' && name in values.global ? <Badge color="blue">Overrides team value</Badge> : null}</TableCell><TableCell><div className="flex justify-end gap-1">{writes(target) ? <><Button variant="ghost" disabled={saving} onClick={() => openEditor('value', target, name, value)}>Edit</Button><Button variant="ghost" disabled={saving} aria-label={`Delete ${target.scope} value ${name}`} onClick={() => remove('value', target, name)}>Delete</Button></> : null}</div></TableCell></TableRow>)}</TableBody></Table> : <p className="text-caption text-muted-foreground">{loading ? 'Loading values…' : 'No values stored at this scope.'}</p>}
    </section>;
  };
  const team = <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3" aria-label="Team secrets">
        <div className="flex items-center justify-between gap-3"><h2 className="text-subtitle font-semibold">Team secrets</h2>{canForbid ? <Button variant="primary" disabled={saving} onClick={() => openEditor('secret', { scope: 'global' })}>Add team secret</Button> : null}</div>
        <p className="text-body text-muted-foreground">Write-only credentials. Saving creates no grants. Each project needs explicit access for its project space, workspaces, or both.</p>
        {accountSecrets.length ? secretTable(accountSecrets, { scope: 'global' }) : <EmptyState title={loading ? 'Loading team secrets…' : 'No team secrets'} />}
      </section>
      {valuesSection({ scope: 'global' })}
      <section className="flex flex-col gap-4 border-t border-border pt-6" aria-label="Project configuration">
        <div className="flex flex-col gap-2"><h2 className="text-subtitle font-semibold">Project overrides</h2><Select value={projectId} disabled={saving || draft !== null} onValueChange={(id) => { setProjectId(id); setProjectSecrets([]); setValues((current) => ({ global: current.global, project: {} })); setLoading(true); }}><SelectTrigger aria-label="Project for overrides" placeholder="Choose a project" /><SelectContent>{props.projects.map((candidate, index) => <SelectItem key={candidate.id} value={candidate.id} index={index}>{candidate.name}</SelectItem>)}</SelectContent></Select></div>
        {project ? <><div className="flex items-center justify-between gap-3"><h3 className="text-body font-semibold">{project.name} · project secrets</h3><Button variant="secondary" disabled={saving} onClick={() => openEditor('secret', { scope: 'project', projectId })}>Add project secret</Button></div><p className="text-body text-muted-foreground">Project secrets override granted team secrets with the same name. Team writes above never follow this selection.</p>
          {projectSecrets.length ? secretTable(projectSecrets, { scope: 'project', projectId }) : <p className="text-caption text-muted-foreground">{loading ? 'Loading project secrets…' : 'No project secret overrides.'}</p>}
          {accountSecrets.filter((secret) => secret.grants.some((grant) => grant.projectId === projectId)).map((secret) => { const grant = secret.grants.find((candidate) => candidate.projectId === projectId)!; return <p key={secret.name} className="text-caption text-muted-foreground"><code>{secret.name}</code> · {projectSecrets.some((override) => override.name === secret.name) ? 'Overridden by project secret' : `Team grant · project space ${grant.projectSpaceEnabled ? 'on' : 'off'} · workspaces ${grant.workspacesEnabled ? 'on' : 'off'}`}</p>; })}
          {valuesSection({ scope: 'project', projectId })}
          <SecretAsksSection projectId={projectId} projectName={project.name} edits={props.access.editsRulesIn(projectId)} api={props.asks} roles={roles} names={names} canForbid={canForbid} /></> : <p className="text-body text-muted-foreground">Choose an explicit project to read or write its overrides. Team secrets and values work without a project.</p>}
      </section>
    </div>;
  const index = scope === 'Yours' ? 1 : 0;
  return <PageCanvas>
    <PageHeader kicker={props.kicker} title="Secrets & values" description="Store credentials once, grant access explicitly, and keep non-sensitive values visible. No running workspace is required." actions={props.own === undefined || scope === 'Team' ? <Button variant="ghost" disabled={saving || loading} onClick={() => { setError(null); void refresh(); }}>Refresh configuration</Button> : undefined} />
    {props.own === undefined ? team : <>
      <div className="flex flex-col gap-2 pb-6">
        <ScopeTabs scope={scope} onChoose={choose} idPrefix="secrets-scope" />
        <p data-secrets-owner={scope} className="text-body text-muted-foreground">{scope === 'Yours'
          ? 'Your own values for what your projects ask each holder for. Only you see and set them; GitSpace uses one only in workspaces you hold, for your own runs.'
          : 'The team’s secrets and values, and each project’s overrides.'}</p>
      </div>
      <TabsSubtlePanel index={index} selectedIndex={index} idPrefix="secrets-scope" className="flex flex-col gap-8">{scope === 'Yours' ? props.own : team}</TabsSubtlePanel>
    </>}
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open && !saving) setDraft(null); }}>{draft ? <DialogContent size="sm"><DialogHeader><DialogTitle>{draft.replacing ? 'Replace' : 'Add'} {draft.kind}</DialogTitle><DialogDescription>Write target: {targetLabel(draft.target)}. {draft.kind === 'secret' ? 'The credential cannot be viewed after saving.' : 'This value is visible. Use a secret for credentials.'}</DialogDescription></DialogHeader>
      <form id="configuration-entry" className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void save(); }}><InputGroup><InputField index={0} label="Name" disabled={draft.replacing || saving} value={draft.name} onChange={(name) => setDraft({ ...draft, name })} required autoFocus /><InputField index={1} label={draft.kind === 'secret' ? 'Secret value' : 'Value'} type={draft.kind === 'secret' ? 'password' : 'text'} autoComplete={draft.kind === 'secret' ? 'new-password' : 'off'} value={draft.value} onChange={(value) => setDraft({ ...draft, value })} disabled={saving} /></InputGroup>{error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}</form>
      <DialogFooter><Button variant="secondary" disabled={saving} onClick={() => setDraft(null)}>Cancel</Button><Button variant="primary" type="submit" form="configuration-entry" loading={saving} disabled={saving || !draft.name.trim() || (draft.kind === 'secret' && !draft.value)}>Save to {targetLabel(draft.target)}</Button></DialogFooter></DialogContent> : null}</Dialog>
    <Dialog open={grantSecret !== undefined} onOpenChange={(open) => { if (!open && !saving) setGrantName(null); }}>{grantSecret ? <DialogContent size="lg"><DialogHeader><DialogTitle>{grantSecret.name} · project grants</DialogTitle><DialogDescription>New grants enable both kinds of agent. Turn either off, or revoke the entire project grant.</DialogDescription></DialogHeader>
      <Table><TableHeader><TableRow><TableHead>Project</TableHead><TableHead>Project space</TableHead><TableHead>Workspaces</TableHead><TableHead>Grant</TableHead></TableRow></TableHeader><TableBody>{props.projects.map((candidate, index) => { const grant = grantSecret.grants.find((item) => item.projectId === candidate.id); return <TableRow key={candidate.id} index={index}><TableCell>{candidate.name}</TableCell><TableCell>{grant ? <Switch checked={grant.projectSpaceEnabled} label="Project space" disabled={saving} onToggle={() => updateGrant(candidate.id, !grant.projectSpaceEnabled, grant.workspacesEnabled)} /> : 'Not granted'}</TableCell><TableCell>{grant ? <Switch checked={grant.workspacesEnabled} label="Workspaces" disabled={saving} onToggle={() => updateGrant(candidate.id, grant.projectSpaceEnabled, !grant.workspacesEnabled)} /> : 'Not granted'}</TableCell><TableCell>{grant ? <Button variant="ghost" disabled={saving} onClick={() => void mutate(async () => { await props.revoke(grantSecret.name, candidate.id); await refresh(); })}>Revoke</Button> : <Button variant="secondary" disabled={saving} onClick={() => updateGrant(candidate.id, true, true)}>Grant access</Button>}</TableCell></TableRow>; })}</TableBody></Table>
      {!props.projects.length ? <p className="text-caption text-muted-foreground">Create a project before granting access.</p> : null}{error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}<DialogFooter><Button variant="secondary" disabled={saving} onClick={() => setGrantName(null)}>Done</Button></DialogFooter></DialogContent> : null}</Dialog>
    {ruleDialog?.kind === 'edit' ? <EditRuleDialog target={ruleDialog.target} rule={ruleDialog.view.rule} roles={roles} names={names} canForbid={canForbid}
      where={ruleDialog.target.scope === 'team' ? 'Team secret' : `${names.project(ruleDialog.target.projectId)} secret`}
      projects={ruleDialog.target.scope === 'team' ? props.projects : props.projects.filter((candidate) => ruleDialog.target.scope === 'project' && candidate.id === ruleDialog.target.projectId)}
      stepUp={(change) => procedureStepUp('secrets.rule.set', { ...ruleDialog.target, change })?.action ?? null}
      send={(change, proof) => props.setRule(ruleDialog.target, change, proof)} onSaved={() => void refresh()} onClose={() => setRuleDialog(null)} /> : null}
    {ruleDialog?.kind === 'forbid' ? <ForbidShellDialog target={ruleDialog.target} view={ruleDialog.view} names={names}
      send={(change, proof) => props.setRule(ruleDialog.target, change, proof)} onSaved={() => void refresh()} onClose={() => setRuleDialog(null)} /> : null}
  </PageCanvas>;
}
