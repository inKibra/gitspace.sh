// Project settings › Environment (docs/ENVIRONMENT-DESIGN.md): the project's environment as numbered revisions, each a
// whole snapshot of the Instructions ("How to work on this project"), the browser origins it declares, the command
// environment and its Signed callers. A viewer whose role has Project settings (a Lead), and the team's Owners and
// Admins in every project, members of it or not, save a revision, roll back to an earlier one, and approve or decline
// proposals; any other member of the project proposes. Roll back saves a new revision with the old snapshot, so history
// is never rewritten. Workspace setup, today's lifecycle view of the project's base space, stays beneath while
// workspaces still read their setup from the repository.
import { Button } from '@gitspace/ui';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import {
  EMPTY_ENVIRONMENT_SNAPSHOT, EnvironmentSnapshotSchema, INSTRUCTION_SLOT_LABEL, VARIANT_SLOTS, parseSignedCallers, proposalStale, rebase, revisionDiff, signedCallerLines, slotText, snapshotError,
  variantsOf, type EnvironmentImport, type EnvironmentRevision, type EnvironmentRevisionsView, type EnvironmentSnapshot, type VariantSlot,
} from '@gitspace/protocol/environment-revisions';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { rpcClient } from '../rpc-client.js';
import { Field, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, Summary, refusalOf } from '../settings/team-kit.js';
import { ProjectCommands } from './ProjectCommands.js';
import { ProjectProfiles } from './ProjectProfiles.js';
import { environmentRevisionFromUrl } from '../routes.js';
import { whyAccount, type AccountRole, type ProjectAction } from '@gitspace/protocol/teams';

/** What the viewer may do: `save` (a Lead's Project settings, or an Owner or Admin), `propose` (another role in the
 * project), or read only. */
export type EnvironmentAccess = 'save' | 'propose' | 'read';

/** The viewer's access to a project's Environment: `save` for an account role that edits every project's Instructions
 * (`account.instructions`: Owners and Admins, members or not) or a project role with Project settings, `propose` for
 * another role in the project, else read only. */
export function environmentAccess(accountRole: AccountRole | null, projectRole: { allowed: readonly ProjectAction[] } | undefined): EnvironmentAccess {
  if (whyAccount(accountRole, 'account.instructions') === null || projectRole?.allowed.includes('project.settings')) return 'save';
  return projectRole ? 'propose' : 'read';
}

type Dialog =
  | { kind: 'edit' }
  | { kind: 'revision'; n: number }
  | { kind: 'rollBack'; n: number }
  | { kind: 'decide'; n: number; decision: 'approve' | 'decline' }
  | { kind: 'import' };

const SOURCE_LABEL: Readonly<Record<EnvironmentRevision['source'], string>> = { lead: 'Saved', member: 'Proposed', agent: 'Agent', import: 'Imported', rollback: 'Roll back' };

const VARIANTS_COPY = 'Base applies everywhere. A section applies to that kind of agent, or while the workspace is in that phase.';
const DELIVERY_COPY = 'A saved change reaches new conversations in full, and running conversations as a change notice with the revision’s diff.';
const VARIANT_GROUPS: ReadonlyArray<{ title: string; slots: readonly VariantSlot[] }> = [
  { title: 'Agent kind', slots: ['project', 'workspace'] },
  { title: 'Phase', slots: ['plan', 'code', 'review', 'ship'] },
];

/** Each variant's text in `snapshot`, for the form; empty without one. */
function variantForm(snapshot: EnvironmentSnapshot | null): Record<VariantSlot, string> {
  const text = (slot: VariantSlot): string => snapshot ? slotText(snapshot, slot) : '';
  return { project: text('project'), workspace: text('workspace'), plan: text('plan'), code: text('code'), review: text('review'), ship: text('ship') };
}

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part, index) => part.startsWith('`') && part.endsWith('`') && part.length > 1
    ? <code key={index} className="rounded bg-surface-2 px-1 font-mono text-[12px]">{part.slice(1, -1)}</code>
    : part.startsWith('**') && part.endsWith('**') && part.length > 4 ? <strong key={index} className="font-semibold">{part.slice(2, -2)}</strong> : <Fragment key={index}>{part}</Fragment>);
}
/** The Instructions as people read them: headings, bullets, paragraphs, `code` and **bold**. */
function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let items: string[] = [];
  const flush = (key: number): void => { if (items.length) blocks.push(<ul key={`ul-${key}`} className="ml-4 list-disc space-y-0.5">{items.map((item, index) => <li key={index}>{inline(item)}</li>)}</ul>); items = []; };
  text.split('\n').forEach((line, index) => {
    if (line.startsWith('- ')) { items.push(line.slice(2)); return; }
    flush(index);
    if (line.startsWith('## ')) blocks.push(<h4 key={index} className="mt-2 text-body font-semibold text-foreground">{inline(line.slice(3))}</h4>);
    else if (line.startsWith('# ')) blocks.push(<h3 key={index} className="text-subtitle font-semibold text-foreground">{inline(line.slice(2))}</h3>);
    else if (line.trim()) blocks.push(<p key={index}>{inline(line)}</p>);
  });
  flush(-1);
  return <div data-markdown="" className="flex flex-col gap-1.5 text-body text-foreground [overflow-wrap:anywhere]">{blocks}</div>;
}

/** Diff lines: removed ("- ") red, added ("+ ") green, a section label ("@ ") as a heading, unchanged muted. */
function DiffBlock({ lines, label }: { lines: readonly string[]; label: string }) {
  return <pre aria-label={label} data-diff="" className="max-h-80 overflow-auto rounded-lg bg-surface-2 px-2.5 py-2 font-mono text-[11.5px] leading-5">
    {lines.length ? lines.map((line, index) => line.startsWith('@ ')
      ? <div key={`${index}:${line}`} data-line="section" className="mt-1.5 font-sans text-caption font-semibold text-foreground first:mt-0">{line.slice(2)}</div>
      : <div key={`${index}:${line}`} data-line={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'same'}
        className={line.startsWith('+') ? 'text-[#067647]' : line.startsWith('-') ? 'text-destructive' : 'text-muted-foreground'}>{line}</div>) : <div className="text-muted-foreground">No differences.</div>}
  </pre>;
}

/** Base, then each variant with text under its section label. */
function Instructions({ snapshot }: { snapshot: Pick<EnvironmentSnapshot, 'instructions' | 'variants'> }) {
  return <div className="flex flex-col gap-3">
    <Markdown text={snapshot.instructions} />
    {VARIANT_SLOTS.filter((slot) => slotText(snapshot, slot)).map((slot) => <div key={slot} data-variant={slot} className="flex flex-col gap-1.5 border-t border-border pt-2.5">
      <span className="text-caption font-medium text-muted-foreground">{INSTRUCTION_SLOT_LABEL[slot]}</span>
      <Markdown text={slotText(snapshot, slot)} />
    </div>)}
  </div>;
}

/** What an import read besides its snapshot: suggestions nothing is made from, and what it did not read. */
function ImportNotes({ imported }: { imported: EnvironmentImport }) {
  const { checks, scripts, values, secrets, skipped } = imported;
  return <div data-import-notes="" className="flex flex-col gap-3">
    <Hint>Read from {imported.repository} at {imported.branch} ({imported.commit.slice(0, 7)}): {imported.files.join(', ')}.</Hint>
    {checks.length || scripts.length || values.length || secrets.length ? <Labelled label="Suggestions (nothing is made from these)">
      <Hint>Add machine profiles for the checks and setup scripts, and ask for the values and secrets, yourself.</Hint>
      {checks.length ? <Summary rows={checks.map((check): [string, string] => [`Check: ${check.label}`, check.command])} /> : null}
      {values.length ? <Summary rows={values.map((value): [string, string] => [`Value: ${value.name}`, `${value.required ? 'Required' : 'Optional'}${value.description ? ` · ${value.description}` : ''}`])} /> : null}
      {secrets.length ? <Summary rows={[['Secret names', secrets.join(', ')]]} /> : null}
      {scripts.map((script) => <div key={`${script.phase}/${script.fileName}`} className="flex flex-col gap-1">
        <span className="text-caption text-muted-foreground">Setup script {script.phase}/{script.fileName}</span>
        <pre aria-label={`Script ${script.phase}/${script.fileName}`} className="max-h-40 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-caption">{script.content}</pre>
      </div>)}
    </Labelled> : null}
    {skipped.length ? <Labelled label="Not imported"><Summary rows={skipped.map((entry): [string, string] => [entry.what, entry.why])} /></Labelled> : null}
  </div>;
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">{label}</span>{children}</div>;
}

function TextArea({ label, value, onChange, rows, mono = false, placeholder }: { label: string; value: string; onChange(value: string): void; rows: number; mono?: boolean; placeholder?: string }) {
  return <label className="flex flex-col gap-1.5">
    <span className="text-caption font-medium text-foreground">{label}</span>
    <textarea value={value} rows={rows} placeholder={placeholder} onChange={(event) => onChange(event.target.value)}
      className={`w-full resize-y rounded-xl bg-surface-1 px-3 py-2 text-body text-foreground outline-none placeholder:text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)] focus:shadow-[inset_0_0_0_1.5px_#6B97FF] ${mono ? 'font-mono text-[12px]' : ''}`} />
  </label>;
}

function lines(text: string): string[] { return text.split('\n').map((line) => line.trim()).filter(Boolean); }

/** The form's text as a snapshot, keeping `profiles` from the current revision; or why it isn't one. It always carries
 * `variants` (`{}` when every section is empty), so the save writes this page's sections rather than keeping the
 * current revision's. */
function snapshotOf(form: { instructions: string; variants: Readonly<Record<VariantSlot, string>>; origins: string; path: string; env: string; signedCallers: string }, profiles: readonly string[]): { snapshot: EnvironmentSnapshot } | { error: string } {
  const env: Record<string, string> = {};
  for (const [index, line] of lines(form.env).entries()) {
    const split = line.indexOf('=');
    if (split <= 0) return { error: `Environment variables, line ${index + 1}: write NAME=value.` };
    env[line.slice(0, split).trim()] = line.slice(split + 1).trim();
  }
  const routes = parseSignedCallers(form.signedCallers);
  if ('error' in routes) return routes;
  const { signedCallers } = routes;
  const path = lines(form.path);
  const terminal = { ...(path.length ? { path } : {}), ...(Object.keys(env).length ? { env } : {}) };
  const parsed = EnvironmentSnapshotSchema.safeParse({ instructions: form.instructions, profiles, browser: { origins: lines(form.origins) }, ...(path.length || Object.keys(env).length ? { terminal } : {}), ...(signedCallers.length ? { signedCallers } : {}), variants: variantsOf((slot) => form.variants[slot]) ?? {} });
  if (parsed.success) return { snapshot: { ...parsed.data, variants: parsed.data.variants ?? {} } };
  const issue = parsed.error.issues[0];
  const field = issue?.path[0] === 'browser' ? `Browser origins, line ${Number(issue.path[2] ?? 0) + 1}` : issue?.path[0] === 'terminal' ? issue.path[1] === 'path' ? `PATH entries, line ${Number(issue.path[2] ?? 0) + 1}` : `Environment variable ${String(issue.path[2] ?? '')}` : issue?.path[0] === 'variants' ? 'Variants' : 'Instructions';
  return { error: `${field}: ${issue?.message ?? 'not valid'}` };
}

/** Project settings › Environment. `scripts` is the project's Approved scripts section; `setup` its Workspace setup view.
 * `proposesLibrary`: the viewer leads the project but can't save the team's machine profile library (`ProjectProfiles`). */
export function ProjectEnvironment({ projectId, projectName, access, proposesLibrary, scripts, setup }: { projectId: string; projectName: string; access: EnvironmentAccess; proposesLibrary: boolean; scripts: ReactNode; setup: ReactNode }) {
  const [view, setView] = useState<EnvironmentRevisionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  /** Reads the revisions; a project whose import is pending runs it, once, for a viewer with a role in it. */
  const load = async (): Promise<void> => {
    const result = await rpcClient.environment.revisions.list({ projectId });
    if (result.status === 'error') { setError(refusalOf(result.error, 'Read the environment revisions')); return; }
    setView(result.value);
    setError(null);
    if (result.value.importState !== 'pending' || access === 'read') return;
    const imported = await rpcClient.environment.revisions.import({ projectId });
    if (imported.status === 'error') { setImportError(refusalOf(imported.error, 'Import from the repository')); return; }
    setView(imported.value);
    setImportError(null);
  };
  useEffect(() => {
    setView(null);
    const linked = environmentRevisionFromUrl(new URL(window.location.href));
    setDialog(linked === null ? null : { kind: 'revision', n: linked });
    void load();
    void rpcClient.projects.members.list({ projectId }).then((result) => {
      if (result.status === 'ok') setNames(new Map(result.value.map((member) => [member.principalId, member.displayName?.trim() || member.principalId])));
    });
  }, [projectId]);
  const nameOf = (principalId: string): string => names.get(principalId) ?? principalId;
  const current = view?.current ?? null;
  const proposals = (view?.revisions ?? []).filter((revision) => revision.state === 'proposed').sort((a, b) => a.n - b.n);
  const history = (view?.revisions ?? []).filter((revision) => revision.state !== 'proposed');
  const changeLabel = access === 'save' ? current ? 'Edit' : 'Write the first revision' : 'Propose a change';
  const readOnly = access === 'read' ? `Only members of ${projectName} propose changes; its Leads and the team’s Owners and Admins save them.` : null;
  const change = access === 'read' ? null : <>
    {access === 'save' ? <Button variant="secondary" onClick={() => setDialog({ kind: 'import' })}>Import from AGENTS.md or CLAUDE.md</Button> : null}
    <Button variant="primary" onClick={() => setDialog({ kind: 'edit' })}>{changeLabel}</Button>
  </>;
  const closed = (): void => { setDialog(null); void load(); };
  return <PageCanvas>
    <PageHeader kicker={`${projectName} · Project settings`} title="Environment"
      description={`How to work on ${projectName}, the browser origins it declares, its command environment and its signed callers, saved as numbered revisions. Every revision keeps its diff, and Roll back saves an earlier one again as a new revision.`} actions={change} />
    <div className="flex flex-col gap-8">
      {error ? <div className="flex flex-col items-start gap-2"><FlowError>{error}</FlowError><Button variant="ghost" size="compact" onClick={() => void load()}>Retry</Button></div> : null}
      {view === null ? error ? null : <Hint>Loading revisions…</Hint> : <>
        <Note>Revisions are kept here. Once one is saved, workspaces take its browser origins, command environment, machine profiles and signed callers; until then they read those from the repository, as Workspace setup below shows.</Note>
        {importError ? <FlowError>The import from the repository did not run: {importError}</FlowError> : null}
        {proposals.length ? <Section title="Proposals" description={`Changes proposed against a saved revision. ${access === 'save' ? 'Each is in your Needs you until it is decided. Approving one makes it current, re-applied to the current revision when a newer one was saved since.' : 'A Lead, Owner or Admin approves it here; it is in their Needs you until then.'}`}>
          <Rows label="Proposals">{proposals.map((proposal, index) => <Row key={proposal.n} index={index} title={<span data-proposal={proposal.n}>Revision {proposal.n}: {proposal.summary}</span>}
            description={`Proposed by ${nameOf(proposal.by)} · ${new Date(proposal.at).toLocaleString()} · against ${proposal.baseN === null ? 'no saved revision' : `revision ${proposal.baseN}`}${proposalStale(proposal, current?.n ?? null) ? ` · revision ${current?.n} was saved since` : ''}`}>
            <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'revision', n: proposal.n })}>View diff</Button>
            {access === 'save' ? <>
              <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'decide', n: proposal.n, decision: 'decline' })}>Decline</Button>
              <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'decide', n: proposal.n, decision: 'approve' })}>Approve</Button>
            </> : null}
          </Row>)}</Rows>
        </Section> : null}
        <Section title="Instructions" scope="Project" readOnly={readOnly} description={`How to work on this project, in markdown: how to run the app and the tests, where fixtures come from. Name secrets; never paste their values. Agents read these Instructions first, then the repository’s AGENTS.md, .agents/ and .omp/. ${VARIANTS_COPY} ${DELIVERY_COPY}`}>
          {current ? <div data-current-revision={current.n} className="flex flex-col gap-2 rounded-xl px-4 py-3 shadow-[inset_0_0_0_1px_var(--border)]">
            <span className="text-caption text-muted-foreground">Revision {current.n} · {current.summary} · {nameOf(current.by)} · {new Date(current.at).toLocaleString()}</span>
            <Instructions snapshot={current.snapshot} />
          </div> : <Hint>No revision is saved yet. {access === 'save' ? 'Write the first revision to start the history.' : access === 'propose' ? 'Propose the first one; a Lead, Owner or Admin approves it.' : ''}</Hint>}
        </Section>
        {current ? <>
          <Section title="Browser origins" description="The sites this revision declares, one host pattern each.">
            {current.snapshot.browser.origins.length ? <ul aria-label="Browser origins" className="flex flex-wrap gap-1.5">{current.snapshot.browser.origins.map((origin) => <li key={origin}><Pill>{origin}</Pill></li>)}</ul> : <Hint>None declared.</Hint>}
          </Section>
          <Section title="Command environment" description="PATH entries (checkout-relative or ~/) and plain environment variables this revision declares for commands.">
            {current.snapshot.terminal ? <Summary rows={[['PATH entries', current.snapshot.terminal.path?.join(', ') || 'None'], ['Variables', Object.entries(current.snapshot.terminal.env ?? {}).map(([name, value]) => `${name}=${value}`).join(', ') || 'None']]} /> : <Hint>None declared.</Hint>}
          </Section>
          <Section title="Signed callers" description="The routes of each service’s workspace URL that a caller with a registered credential (or, where a route says tokens, a GitSpace-signed service token) may reach. Approved like a script in Workspace setup; a machine/prepare, provision or materialize run registers them.">
            {signedCallerLines(current.snapshot).length ? <ul aria-label="Signed callers" className="flex flex-col gap-1 font-mono text-caption">{signedCallerLines(current.snapshot).map((line) => <li key={line}>{line}</li>)}</ul> : <Hint>None declared.</Hint>}
          </Section>
          <ProjectProfiles projectId={projectId} projectName={projectName} current={current} access={access} proposesLibrary={proposesLibrary} onSaved={setView} />
        </> : null}
        {history.length ? <Section title="History" description="Every saved revision, newest first, with declined proposals. Nothing is deleted.">
          <Rows label="Revisions">{history.map((revision, index) => <Row key={revision.n} index={index}
            title={<span data-revision={revision.n} className="flex flex-wrap items-center gap-2">Revision {revision.n}: {revision.summary}{revision.n === current?.n ? <Pill tone="blue">Current</Pill> : null}{revision.state === 'declined' ? <Pill tone="amber">Declined</Pill> : <Pill>{SOURCE_LABEL[revision.source]}</Pill>}</span>}
            description={`${nameOf(revision.by)} · ${new Date(revision.at).toLocaleString()}${revision.decidedBy ? ` · ${revision.state === 'declined' ? 'declined' : 'approved'} by ${nameOf(revision.decidedBy)}` : ''}${revision.declineReason ? `: ${revision.declineReason}` : ''}`}>
            <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'revision', n: revision.n })}>View diff</Button>
            {access === 'save' && revision.state === 'saved' && revision.n !== current?.n ? <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'rollBack', n: revision.n })}>Roll back</Button> : null}
          </Row>)}</Rows>
        </Section> : null}
      </>}
      <ProjectCommands projectId={projectId} projectName={projectName} mayChange={access === 'save'} />
      {scripts}
      <Section title="Workspace setup" description={`What ${projectName}’s base space runs and opens today: machines, services, scripts and browser sites.`}>{setup}</Section>
    </div>
    {view && dialog?.kind === 'edit' && access !== 'read' ? <EditDialog projectId={projectId} projectName={projectName} current={current} propose={access === 'propose'} onSaved={setView} onClose={closed} /> : null}
    {view && dialog?.kind === 'revision' ? <RevisionDialog view={view} n={dialog.n} nameOf={nameOf} onRollBack={access === 'save' ? () => setDialog({ kind: 'rollBack', n: dialog.n }) : null} onClose={() => setDialog(null)} /> : null}
    {view && current && dialog?.kind === 'rollBack' ? <RollBackDialog projectId={projectId} view={view} current={current} n={dialog.n} onSaved={setView} onClose={closed} /> : null}
    {view && dialog?.kind === 'decide' ? <DecideDialog projectId={projectId} view={view} n={dialog.n} decision={dialog.decision} nameOf={nameOf} onSaved={setView} onClose={closed} /> : null}
    {view && dialog?.kind === 'import' && access === 'save' ? <ImportDialog projectId={projectId} view={view} onSaved={(next) => { setView(next); setImportError(null); }} onClose={closed} /> : null}
  </PageCanvas>;
}

function EditDialog({ projectId, projectName, current, propose, onSaved, onClose }: {
  projectId: string; projectName: string; current: EnvironmentRevision | null; propose: boolean; onSaved(view: EnvironmentRevisionsView): void; onClose(): void;
}) {
  const base = current?.snapshot ?? null;
  const [form, setForm] = useState(() => ({
    instructions: base?.instructions ?? `# How to work on ${projectName}\n\n`,
    variants: variantForm(base),
    origins: (base?.browser.origins ?? []).join('\n'),
    path: (base?.terminal?.path ?? []).join('\n'),
    env: Object.entries(base?.terminal?.env ?? {}).map(([name, value]) => `${name}=${value}`).join('\n'),
    signedCallers: signedCallerLines(base ?? {}).join('\n'),
  }));
  const [step, setStep] = useState(0);
  const [summary, setSummary] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<number | null>(null);
  const built = snapshotOf(form, base?.profiles ?? []);
  const snapshot = 'snapshot' in built ? built.snapshot : null;
  const diff = snapshot ? revisionDiff(base ?? undefined, snapshot) : [];
  const changed = diff.filter((line) => line.startsWith('+') || line.startsWith('-')).length;
  const edit = (field: Exclude<keyof typeof form, 'variants'>) => (value: string): void => { setForm({ ...form, [field]: value }); setError(null); };
  const editVariant = (slot: VariantSlot) => (value: string): void => { setForm({ ...form, variants: { ...form.variants, [slot]: value } }); setError(null); };
  const [variantsOpen, setVariantsOpen] = useState(() => VARIANT_SLOTS.some((slot) => form.variants[slot] !== ''));
  const verb = propose ? 'Propose' : 'Save';
  const advance = async (): Promise<void> => {
    setError(null);
    if (step === 0) {
      const problem = 'error' in built ? built.error : snapshot ? snapshotError(snapshot, base) : null;
      if (problem) { setError(problem); return; }
      setStep(1);
      return;
    }
    if (!summary.trim()) { setError('Say what changed, in a line: it heads the revision in the history.'); return; }
    if (!snapshot) return;
    setBusy(true);
    const result = propose
      ? await rpcClient.environment.revisions.propose({ projectId, snapshot, summary: summary.trim() })
      : await rpcClient.environment.revisions.save({ projectId, expected: current?.n ?? null, snapshot, summary: summary.trim() });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `${verb} the revision`)); return; }
    onSaved(result.value);
    setMade(result.value.revisions[0]?.n ?? null);
  };
  const title = propose ? `Propose a change to ${projectName}’s environment` : current ? `Edit ${projectName}’s environment` : `${projectName}’s first environment revision`;
  return <FlowDialog id="edit-environment" wide title={title} steps={['Write', propose ? 'Propose' : 'Save']} step={step} done={made !== null} onClose={onClose}
    description={made !== null ? undefined : propose ? `Your role here doesn’t change Project settings, so this is a proposal: it goes to the Needs you of the project’s Leads and the team’s Owners and Admins, and one of them approves it in Environment. ${current ? `Revision ${current.n} stays current until then.` : ''}` : current ? `Saving makes the next revision current; revision ${current.n} stays in the history and Roll back can return to it.` : 'Saving starts the history at revision 1.'}
    footer={made !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      {step > 0 ? <Button variant="ghost" disabled={busy} onClick={() => { setError(null); setStep(0); }}>Back</Button> : <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>}
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void advance()}>{step === 0 ? 'Next' : verb}</Button>
    </>}>
    {made !== null ? <FlowSuccess title={propose ? `Proposed as revision ${made}` : `Revision ${made} is current`}>{propose ? 'It’s listed under Proposals until a Lead, Owner or Admin approves or declines it.' : 'It heads the history; the previous revision stays there.'}</FlowSuccess>
      : step === 0 ? <>
        <TextArea label="How to work on this project (markdown)" value={form.instructions} onChange={edit('instructions')} rows={14} mono />
        <details data-variants="" open={variantsOpen} onToggle={(event) => setVariantsOpen(event.currentTarget.open)} className="rounded-xl px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
          <summary className="cursor-pointer text-caption font-medium text-foreground">Variants <span className="font-normal text-muted-foreground">· {VARIANT_SLOTS.filter((slot) => form.variants[slot] !== '').length} of {VARIANT_SLOTS.length} written</span></summary>
          <div className="mt-2.5 flex flex-col gap-3">
            <Hint>{VARIANTS_COPY} Each section is at most 32 KiB.</Hint>
            {VARIANT_GROUPS.map((group) => <div key={group.title} data-variant-group={group.title} className="flex flex-col gap-2">
              <span className="text-caption font-semibold text-muted-foreground">{group.title}</span>
              <div className="grid gap-3 sm:grid-cols-2">
                {group.slots.map((slot) => <TextArea key={slot} label={INSTRUCTION_SLOT_LABEL[slot]} value={form.variants[slot]} onChange={editVariant(slot)} rows={4} mono />)}
              </div>
            </div>)}
          </div>
        </details>
        <TextArea label="Browser origins (one per line: host, *.host or *)" value={form.origins} onChange={edit('origins')} rows={3} mono placeholder="app.example.com" />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextArea label="PATH entries (one per line)" value={form.path} onChange={edit('path')} rows={3} mono placeholder="node_modules/.bin" />
          <TextArea label="Environment variables (NAME=value per line)" value={form.env} onChange={edit('env')} rows={3} mono placeholder="NODE_ENV=development" />
        </div>
        <TextArea label="Signed callers (one route per line: service port METHOD /path, then tokens to admit GitSpace-signed tokens)" value={form.signedCallers} onChange={edit('signedCallers')} rows={3} mono placeholder="api http POST /webhooks/*" />
        {error ? <FlowError>{error}</FlowError> : null}
      </> : <>
        <Labelled label="Preview"><div className="max-h-72 overflow-y-auto rounded-xl px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--border)]"><Instructions snapshot={{ instructions: form.instructions, variants: snapshot?.variants }} /></div></Labelled>
        <Labelled label={current ? `Against revision ${current.n}` : 'Everything it writes'}><DiffBlock lines={diff} label="Environment diff" /></Labelled>
        <Field label="What changed" placeholder="e.g. Tests run with --pool=forks" value={summary} onChange={(value) => { setSummary(value); setError(null); }} error={error} />
        <Hint>{changed} changed {changed === 1 ? 'line' : 'lines'}.</Hint>
      </>}
  </FlowDialog>;
}

function RevisionDialog({ view, n, nameOf, onRollBack, onClose }: { view: EnvironmentRevisionsView; n: number; nameOf(id: string): string; onRollBack: (() => void) | null; onClose(): void }) {
  const revision = view.revisions.find((entry) => entry.n === n);
  if (!revision) return null;
  const saved = view.revisions.filter((entry) => entry.state === 'saved');
  const previous = revision.state === 'saved' ? saved.find((entry) => entry.n < n) : saved.find((entry) => entry.n === revision.baseN);
  const isCurrent = view.current?.n === n;
  return <FlowDialog id="revision-diff" wide title={`Revision ${n}${isCurrent ? ' · current' : revision.state === 'proposed' ? ' · proposed' : revision.state === 'declined' ? ' · declined' : ''}`}
    description={`${revision.summary} · ${nameOf(revision.by)} · ${new Date(revision.at).toLocaleString()}`} onClose={onClose}
    footer={<>{onRollBack && revision.state === 'saved' && !isCurrent ? <Button variant="secondary" onClick={onRollBack}>Roll back to revision {n}</Button> : null}<Button variant="primary" onClick={onClose}>Close</Button></>}>
    <Hint>{previous ? `Compared with revision ${previous.n} (${previous.summary}).` : 'The first revision: everything it wrote.'}</Hint>
    <DiffBlock lines={revisionDiff(previous?.snapshot, revision.snapshot)} label={`Revision ${n} diff`} />
    {revision.imported ? <ImportNotes imported={revision.imported} /> : null}
  </FlowDialog>;
}

function RollBackDialog({ projectId, view, current, n, onSaved, onClose }: { projectId: string; view: EnvironmentRevisionsView; current: EnvironmentRevision; n: number; onSaved(view: EnvironmentRevisionsView): void; onClose(): void }) {
  const [made, setMade] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = view.revisions.find((entry) => entry.n === n && entry.state === 'saved');
  if (!target) return null;
  const confirm = async (): Promise<void> => {
    setBusy(true);
    const result = await rpcClient.environment.revisions.rollBack({ projectId, n, expected: current.n });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, 'Roll back')); return; }
    onSaved(result.value);
    setMade(result.value.current?.n ?? null);
  };
  return <FlowDialog id="roll-back" wide title={`Roll back to revision ${n}?`} description={target.summary} done={made !== null} onClose={onClose}
    footer={made !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void confirm()}>Roll back</Button></>}>
    {made !== null ? <FlowSuccess title={`Revision ${made} is current: revision ${n}’s contents`}>Revisions after {n} stay in the history.</FlowSuccess> : <>
      <Labelled label={`What changes against revision ${current.n} (current)`}><DiffBlock lines={revisionDiff(current.snapshot, target.snapshot)} label="Roll back diff" /></Labelled>
      <Hint>It saves revision {n}’s contents as a new revision; nothing is deleted.</Hint>
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

function DecideDialog({ projectId, view, n, decision, nameOf, onSaved, onClose }: {
  projectId: string; view: EnvironmentRevisionsView; n: number; decision: 'approve' | 'decline'; nameOf(id: string): string; onSaved(view: EnvironmentRevisionsView): void; onClose(): void;
}) {
  const [proposal] = useState(() => view.revisions.find((entry) => entry.n === n && entry.state === 'proposed'));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ n: number; previous: number | null } | null>(null);
  if (!proposal) return null;
  const current = view.current;
  const base = proposal.baseN === null ? EMPTY_ENVIRONMENT_SNAPSHOT : view.revisions.find((entry) => entry.n === proposal.baseN)?.snapshot ?? null;
  const stale = proposalStale(proposal, current?.n ?? null);
  const result = !stale ? proposal.snapshot : current && base ? rebase(base, proposal.snapshot, current.snapshot) : null;
  const approve = decision === 'approve';
  const confirm = async (): Promise<void> => {
    if (!approve && !reason.trim()) { setError(`Say why, so ${nameOf(proposal.by)} knows what to change.`); return; }
    setBusy(true);
    const sent = approve
      ? await rpcClient.environment.revisions.approve({ projectId, n })
      : await rpcClient.environment.revisions.decline({ projectId, n, reason: reason.trim() });
    setBusy(false);
    if (sent.status === 'error') { setError(refusalOf(sent.error, approve ? 'Approve the proposal' : 'Decline the proposal')); return; }
    onSaved(sent.value);
    setDone({ n: approve ? sent.value.current?.n ?? n : n, previous: current?.n ?? null });
  };
  const blocked = approve && result === null;
  return <FlowDialog id={approve ? 'approve-proposal' : 'decline-proposal'} wide title={`${approve ? 'Approve' : 'Decline'} proposed revision ${n}?`}
    description={`${proposal.summary} · from ${nameOf(proposal.by)} · ${new Date(proposal.at).toLocaleString()}`} done={done !== null} onClose={onClose}
    footer={done !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      {blocked ? null : <Button variant="primary" loading={busy} disabled={busy} onClick={() => void confirm()}>{approve ? stale && current ? `Approve against revision ${current.n}` : 'Approve' : 'Decline'}</Button>}</>}>
    {done !== null ? <FlowSuccess title={approve ? `Revision ${done.n} is current` : `Declined revision ${n}`}>{approve ? done.previous === null ? 'It is the first saved revision.' : `Revision ${done.previous} stays in the history, and Roll back can return to it.` : 'Your reason is recorded with it in the history. Nothing else changed.'}</FlowSuccess> : <>
      {stale && current ? <>
        <div data-stale-proposal="" className="rounded-xl bg-[color-mix(in_oklab,#f79009_10%,transparent)] px-3 py-2 text-caption text-foreground">Made against {proposal.baseN === null ? 'no saved revision' : `revision ${proposal.baseN}`}. Revision {current.n} was saved since, so {approve ? `approving re-applies its change to revision ${current.n} instead of replacing it.` : `its change is shown re-applied to revision ${current.n}.`}</div>
        <Labelled label={`Its change, against ${proposal.baseN === null ? 'nothing' : `revision ${proposal.baseN}`}`}><DiffBlock lines={revisionDiff(base ?? undefined, proposal.snapshot)} label={`Proposed revision ${n} against its base`} /></Labelled>
        {result ? <Labelled label={`Re-diffed against revision ${current.n} (current)`}><DiffBlock lines={revisionDiff(current.snapshot, result)} label={`Proposed revision ${n} re-diffed`} /></Labelled>
          : <FlowError>Revision {current.n} changed the lines this proposal edits, so it no longer applies. Decline it and ask {nameOf(proposal.by)} to propose again against revision {current.n}.</FlowError>}
      </> : <Labelled label={current ? `Against revision ${current.n} (current)` : 'Everything it writes'}><DiffBlock lines={revisionDiff(current?.snapshot, proposal.snapshot)} label={`Proposed revision ${n} diff`} /></Labelled>}
      {proposal.imported ? <ImportNotes imported={proposal.imported} /> : null}
      {approve ? result ? <Hint>{current ? `Approving makes it current; revision ${current.n} stays in the history and Roll back can return to it.` : 'Approving makes it the first saved revision.'}</Hint> : null
        : <TextArea label="Why (recorded with the proposal)" value={reason} onChange={(value) => { setReason(value); setError(null); }} rows={3} />}
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** "Import from AGENTS.md or CLAUDE.md": the import again, as a proposal a Lead, Owner or Admin then approves or declines. */
function ImportDialog({ projectId, view, onSaved, onClose }: { projectId: string; view: EnvironmentRevisionsView; onSaved(view: EnvironmentRevisionsView): void; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<EnvironmentRevisionsView | null>(null);
  const open = view.revisions.find((revision) => revision.state === 'proposed' && revision.source === 'import');
  const proposed = made?.revisions.find((revision) => revision.state === 'proposed' && revision.source === 'import');
  const confirm = async (): Promise<void> => {
    setBusy(true);
    const result = await rpcClient.environment.revisions.reimport({ projectId });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, 'Import from the repository')); return; }
    onSaved(result.value);
    setMade(result.value);
  };
  return <FlowDialog id="import-environment" wide title="Import from AGENTS.md or CLAUDE.md" description="Reads the project’s first repository again and proposes what it holds." done={made !== null} onClose={onClose}
    footer={made !== null ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy || open !== undefined} onClick={() => void confirm()}>Import</Button></>}>
    {made !== null ? proposed ? <FlowSuccess title={`Proposed revision ${proposed.n}`}>Approve or decline it under Proposals. Nothing changes until then.</FlowSuccess>
      : <FlowSuccess title="Nothing to import">The first repository has no AGENTS.md, CLAUDE.md or .gitspace/ at its base branch.</FlowSuccess> : <>
      <Hint>Reads AGENTS.md, CLAUDE.md and .gitspace/ at the base branch of the project’s first repository in GitSpace. The proposal carries their Instructions text, browser origins, command environment and the signed-caller routes of .gitspace/services.json. Checks, setup scripts, values and secret names are listed with it, and nothing is made from them. With several repositories, only the first is read.</Hint>
      {open ? <FlowError>Approve or decline the import’s proposal, revision {open.n}, first.</FlowError> : null}
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}
