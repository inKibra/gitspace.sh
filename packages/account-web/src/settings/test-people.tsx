// Project settings › Sites & test people: the pretend sign-ins and the made-up users of the project's app. Everybody in the
// project sees them; whoever may edit its settings changes them.
import { SIGN_IN_PROVIDERS, testPersonId, type SignInProvider, type SignInProviderId, type TestPeople as People, type TestPeopleChange } from '@gitspace/protocol/test-people';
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

/** How an app reads a provider's address. `line`: the line, as Auth.js and most libraries have it, with the variable's name
 * between its two parts. `hint`: what stands over it. `secret`: what there is to say of the client secret. */
interface Reads { line: readonly [string, string]; hint: string; secret?: string }
const MOSTLY = 'Most apps don’t read this one yet. It is the one line to change:';
const READS: Readonly<Record<SignInProviderId, Reads>> = {
  google: { line: ['issuer: process.env.', ' ?? \'https://accounts.google.com\''], hint: MOSTLY },
  microsoft: { line: ['issuer: process.env.', ' ?? \'https://login.microsoftonline.com/<your tenant>/v2.0\''], hint: 'It ends in the tenant and v2.0, as Microsoft’s does. With MSAL it is the authority. It is the one line to change:' },
  okta: { line: ['issuer: process.env.', ''], hint: 'Okta’s address is another for every company, so your app may read it already. This is the line:' },
  apple: { line: ['issuer: process.env.', ' ?? \'https://appleid.apple.com\''], hint: MOSTLY, secret: 'An app that signs its own secret goes on doing so. Any is good here.' },
  github: { line: ['enterprise: { baseUrl: process.env.', ' }'], hint: 'To your app it is a GitHub Enterprise Server, with its API at /api/v3. It is the one line to change:' },
  slack: { line: ['issuer: process.env.', ' ?? \'https://slack.com\''], hint: MOSTLY },
};

/** `line`: where the page says what was changed. */
export function TestPeople({ project, line }: { project: { id: string; name: string }; line: ChangeLine }) {
  const { value, error, refresh, change } = useTestPeople(project.id);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'person' | SignInProviderId | null>(null);
  const run: Run = async (operation, made, done, undo) => {
    const call = (next: TestPeopleChange) => change(() => rpcClient.projects.testPeople.change({ projectId: project.id, change: next }));
    setBusy(true);
    const refusal = await makeChange(line, operation, () => call(made), done, undo ? () => call(undo) : undefined);
    setBusy(false);
    return refusal;
  };
  if (value === null) return error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div> : <Hint>Loading test people…</Hint>;
  const { people, mayChange } = value;
  const providers = SIGN_IN_PROVIDERS.flatMap(({ id, name }) => value.providers.filter((provider) => provider.id === id).map((provider) => ({ ...provider, name })));
  const named = providers.find(({ id }) => id === dialog);
  return <>
    <Section title="Test people" description="Made-up users of your app. They exist only in workspaces, each with an email address of its own there. They never get into GitSpace."
      actions={mayChange && people.length > 0 ? <Button variant="secondary" size="compact" onClick={() => setDialog('person')}>Add a person</Button> : null}>
      {people.length === 0 ? <div className="flex flex-col items-start gap-3">
        <Hint>{mayChange ? 'Nobody yet. With the first one, your app in a workspace asks a pretend provider who is signing in, not the real one.' : 'Nobody yet. A Lead adds them.'}</Hint>
        {mayChange ? <Button variant="secondary" onClick={() => setDialog('person')}>Add a person</Button> : null}
      </div> : <Rows label="Test people">{people.map(({ id, name, role }, index) => <Row key={id} index={index}
        title={<span className="flex flex-wrap items-baseline gap-x-2">{name}<span className="font-normal text-muted-foreground">{role}</span></span>} description={<>Mail to a workspace’s address with <Code>{`+${id}`}</Code> before the @ is theirs.</>}>
        {mayChange ? <Button variant="ghost" size="compact" aria-label={`Remove ${name}`} disabled={busy} onClick={() => void run('Remove the test person', { kind: 'remove', id }, `${name} is removed.`, { kind: 'add', name, role })}>Remove</Button> : null}
      </Row>)}</Rows>}
      {people.length > 0 ? <Hint>Mail arrives from the addresses in the project’s and the team’s Contacts, so your app’s sender has to be one of them.</Hint> : null}
    </Section>
    <Section title="Sign-ins" description="How test people sign in to your app. In every workspace it asks a pretend provider in place of the real one, and there is nothing to register. Where one is off, your app uses the real one it is set up with, as production always does.">
      <Rows label="Sign-ins">{providers.map(({ id, name, on, names }, index) => <Row key={id} index={index} title={name} description={!on ? undefined
        : people.length === 0 ? 'On once there is a test person.'
        : <>Your app gets <Code>{names.id}</Code>, <Code>{names.secret}</Code> and <Code>{names.issuer}</Code> when it starts next.</>}>
        {mayChange && on ? <Button variant="tertiary" size="compact" aria-label={`Set up your app for ${name}…`} onClick={() => setDialog(id)}>Set up your app…</Button> : null}
        <Switch size="compact" label={`Pretend ${name}`} className="[&>span:last-child]:sr-only" checked={on} disabled={!mayChange || busy} onToggle={() => void run(`Turn the pretend ${name} on or off`, { kind: 'provider', id, on: !on, names }, `The pretend ${name} is ${on ? 'off' : 'on'}. An app gets that when it starts next.`, { kind: 'provider', id, on, names })} />
      </Row>)}</Rows>
    </Section>
    {dialog === 'person' ? <PersonDialog people={people} run={run} onClose={() => setDialog(null)} /> : null}
    {named ? <NamesDialog projectId={project.id} provider={named} run={run} onClose={() => setDialog(null)} /> : null}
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
    <Field label="Role" value={role} onChange={setRole} placeholder="Driver" hint="Your app gets it with a sign-in by Google, Okta or Microsoft, as they send somebody’s groups or roles. Apple, GitHub and Slack tell an app no role." />
    {id ? <Summary rows={[['Mail', <Code key="mail">{`<the workspace’s address>+${id}@…`}</Code>]]} /> : null}
  </ActionDialog>;
}

function NamesDialog({ projectId, provider: { id: provider, name, names }, run, onClose }: { projectId: string; provider: SignInProvider & { name: string }; run: Run; onClose(): void }) {
  const start = useContext(OpenCreateWorkspaceContext);
  const [draft, setDraft] = useState(names);
  const { line: [before, after], hint, secret } = READS[provider], line = `${before}${draft.issuer}${after}`;
  const save = async () => {
    const same = draft.id === names.id && draft.secret === names.secret && draft.issuer === names.issuer;
    return same ? null : run('Save the names', { kind: 'provider', id: provider, on: true, names: draft }, 'Saved. An app gets them when it starts next.', { kind: 'provider', id: provider, on: true, names });
  };
  return <ActionDialog id="app-names" title={`Set up your app for ${name}`} description="GitSpace fills these in for each workspace. Name them as your app reads them." label="Save" onClose={onClose} act={async () => {
    const refusal = await save();
    if (refusal === null) onClose();
    return refusal;
  }}>
    <Field label="Client ID" value={draft.id} onChange={(id) => setDraft({ ...draft, id })} />
    <Field label="Client secret" value={draft.secret} onChange={(next) => setDraft({ ...draft, secret: next })} hint={secret} />
    <Field label={`${name}’s address`} value={draft.issuer} onChange={(issuer) => setDraft({ ...draft, issuer })} hint={hint} />
    <pre className="whitespace-pre-wrap rounded-xl bg-muted px-3 py-2.5 font-mono text-[12px] leading-5 [overflow-wrap:anywhere]">{line}</pre>
    {start ? <div><Button variant="secondary" size="compact" onClick={() => void save().then((refusal) => {
      if (refusal !== null) return;
      onClose();
      start({ projectId, words: {
        name: `Read ${name}’s address from a setting`, branch: `${provider}-address-from-a-setting`,
        prompt: `Our app signs people in with ${name}. Make it read ${name}'s address from the variable ${draft.issuer}, as in \`${line}\`, and go on with the address it uses now where that is not set. Its client ID and secret come from ${draft.id} and ${draft.secret}. ${provider === 'github'
          ? 'The address is that of a GitHub Enterprise Server: the sign-in page is at <address>/login/oauth/authorize, the token at <address>/login/oauth/access_token, and the API at <address>/api/v3 (/user, /user/emails).'
          : `Every address of ${name}'s sign-in the app uses (sign-in page, token, keys, user info) must come from that issuer's /.well-known/openid-configuration.`} In a workspace GitSpace sets the three to a pretend ${name}, whose test people you can sign in as to check it.`,
      } });
    })}>Have an agent change it</Button></div> : null}
  </ActionDialog>;
}
