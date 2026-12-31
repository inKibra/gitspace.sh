// Project settings › Sites & test people: the pretend sign-in and the made-up users of the project's app. Everybody in the
// project sees them; whoever may edit its settings changes them.
import { testPersonId, type GoogleNames, type TestPeople as People, type TestPeopleChange } from '@gitspace/protocol/test-people';
import { Button, Switch } from '@gitspace/ui';
import { useContext, useState } from 'react';
import { useTestPeople } from '../browser-sites.js';
import { OpenCreateWorkspaceContext } from '../GitSpaceShell.js';
import { rpcClient } from '../rpc-client.js';
import { makeChange, type ChangeLine } from './page-parts.js';
import { ActionDialog, Field, FlowError, Hint, Row, Rows, Section, Summary } from './team-kit.js';

const Code = ({ children }: { children: string }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[12px] text-foreground [overflow-wrap:anywhere]">{children}</code>;
/** Makes a change and says how it went; answers why it was refused, or null. */
type Run = (operation: string, change: TestPeopleChange, done: string, undo?: TestPeopleChange) => Promise<string | null>;

/** `line`: where the page says what was changed. */
export function TestPeople({ project, line }: { project: { id: string; name: string }; line: ChangeLine }) {
  const { value, error, refresh, change } = useTestPeople(project.id);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'names' | 'person' | null>(null);
  const run: Run = async (operation, made, done, undo) => {
    const call = (next: TestPeopleChange) => change(() => rpcClient.projects.testPeople.change({ projectId: project.id, change: next }));
    setBusy(true);
    const refusal = await makeChange(line, operation, () => call(made), done, undo ? () => call(undo) : undefined);
    setBusy(false);
    return refusal;
  };
  if (value === null) return error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div> : <Hint>Loading test people…</Hint>;
  const { people, google, mayChange } = value, { names } = google;
  return <>
    <Section title="Test people" description="Made-up users of your app. They exist only in workspaces, each with an email address of its own there. They never get into GitSpace."
      actions={mayChange && people.length > 0 ? <Button variant="secondary" size="compact" onClick={() => setDialog('person')}>Add a person</Button> : null}>
      {people.length === 0 ? <div className="flex flex-col items-start gap-3">
        <Hint>{mayChange ? 'Nobody yet. With the first one, your app in a workspace asks a pretend Google who is signing in, not the real one.' : 'Nobody yet. A Lead adds them.'}</Hint>
        {mayChange ? <Button variant="secondary" onClick={() => setDialog('person')}>Add a person</Button> : null}
      </div> : <Rows label="Test people">{people.map(({ id, name, role }, index) => <Row key={id} index={index}
        title={<span className="flex flex-wrap items-baseline gap-x-2">{name}<span className="font-normal text-muted-foreground">{role}</span></span>} description={<>Mail to a workspace’s address with <Code>{`+${id}`}</Code> before the @ is theirs.</>}>
        {mayChange ? <Button variant="ghost" size="compact" aria-label={`Remove ${name}`} disabled={busy} onClick={() => void run('Remove the test person', { kind: 'remove', id }, `${name} is removed.`, { kind: 'add', name, role })}>Remove</Button> : null}
      </Row>)}</Rows>}
      {people.length > 0 ? <Hint>Mail arrives from the addresses in the project’s and the team’s Contacts, so your app’s sender has to be one of them.</Hint> : null}
    </Section>
    <Section title="Pretend sign-in" description="Your app asks the pretend Google in place of the real one, in every workspace. There is nothing to register at Google.">
      <Rows label="Pretend sign-in"><Row index={0} title="Google" description={!google.on ? 'Off. Your app in a workspace uses the Google it is set up with.'
        : people.length === 0 ? 'On once there is a test person.'
        : <>Your app gets <Code>{names.id}</Code>, <Code>{names.secret}</Code> and <Code>{names.issuer}</Code> in each workspace, when it starts next. Production gets none of them.</>}>
        {mayChange && google.on ? <Button variant="tertiary" size="compact" onClick={() => setDialog('names')}>Set up your app…</Button> : null}
        <Switch size="compact" label="Pretend Google" checked={google.on} disabled={!mayChange || busy} onToggle={() => void run('Turn the pretend Google on or off', { kind: 'google', on: !google.on, names }, `The pretend Google is ${google.on ? 'off' : 'on'}. An app gets that when it starts next.`, { kind: 'google', on: google.on, names })} />
      </Row></Rows>
    </Section>
    {dialog === 'person' ? <PersonDialog people={people} run={run} onClose={() => setDialog(null)} /> : null}
    {dialog === 'names' ? <NamesDialog projectId={project.id} names={names} run={run} onClose={() => setDialog(null)} /> : null}
  </>;
}

function PersonDialog({ people, run, onClose }: { people: People['people']; run: Run; onClose(): void }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const id = testPersonId(name), taken = people.some((person) => person.id === id);
  return <ActionDialog id="test-person" title="Add a test person" label="Add" ready={id !== '' && !taken} onClose={onClose} act={async () => {
    const refusal = await run('Add the test person', { kind: 'add', name, role }, `${name.trim()} is added. Every workspace has them now.`, { kind: 'remove', id });
    if (refusal === null) onClose();
    return refusal;
  }}>
    <Field label="Name" value={name} onChange={setName} placeholder="Ines" autoFocus error={taken ? 'There is somebody of that name already.' : null} />
    <Field label="Role" value={role} onChange={setRole} placeholder="Driver" hint="Your app gets it with the sign-in, as a real provider sends somebody’s groups." />
    {id ? <Summary rows={[['Mail', <Code key="mail">{`<the workspace’s address>+${id}@…`}</Code>]]} /> : null}
  </ActionDialog>;
}

function NamesDialog({ projectId, names, run, onClose }: { projectId: string; names: GoogleNames; run: Run; onClose(): void }) {
  const start = useContext(OpenCreateWorkspaceContext);
  const [draft, setDraft] = useState(names);
  const line = `issuer: process.env.${draft.issuer} ?? 'https://accounts.google.com'`;
  const save = async () => {
    const same = draft.id === names.id && draft.secret === names.secret && draft.issuer === names.issuer;
    return same ? null : run('Save the names', { kind: 'google', on: true, names: draft }, 'Saved. An app gets them when it starts next.', { kind: 'google', on: true, names });
  };
  return <ActionDialog id="app-names" title="Set up your app" description="GitSpace fills these in for each workspace. Name them as your app reads them." label="Save" onClose={onClose} act={async () => {
    const refusal = await save();
    if (refusal === null) onClose();
    return refusal;
  }}>
    <Field label="Client ID" value={draft.id} onChange={(id) => setDraft({ ...draft, id })} />
    <Field label="Client secret" value={draft.secret} onChange={(secret) => setDraft({ ...draft, secret })} />
    <Field label="Google’s address" value={draft.issuer} onChange={(issuer) => setDraft({ ...draft, issuer })} hint="Most apps don’t read this one yet. It is the one line to change:" />
    <pre className="overflow-x-auto rounded-xl bg-muted px-3 py-2.5 font-mono text-[12px] leading-5">{line}</pre>
    {start ? <div><Button variant="secondary" size="compact" onClick={() => void save().then((refusal) => {
      if (refusal !== null) return;
      onClose();
      start({ projectId, words: {
        name: 'Read Google’s address from a setting', branch: 'google-address-from-a-setting',
        prompt: `Our app signs people in with Google. Make it read Google's address from the variable ${draft.issuer} and use https://accounts.google.com when it is not set, as in \`${line}\`. Its client ID and secret come from ${draft.id} and ${draft.secret}. Every address of Google's sign-in the app uses (sign-in page, token, keys, user info) must come from that issuer's /.well-known/openid-configuration. In a workspace GitSpace sets the three to a pretend Google, whose test people you can sign in as to check it.`,
      } });
    })}>Have an agent change it</Button></div> : null}
  </ActionDialog>;
}
