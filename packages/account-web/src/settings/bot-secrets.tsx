// "<bot>'s secrets" under Settings for a bot (TEAMS-DESIGN §10, approvals map B4a), as the teams mock's
// `OwnSecretsSection` and `AddBotSecretFlow` show them: the bot's own secrets (`secrets.bot.*`, called as the bot),
// each with what it unlocks and its rule. Only turns the bot starts get one; its rule says whether only while the bot
// holds the workspace and whether it goes to approved scripts or waits for the sponsor's approval of each use, which
// asks the sponsor in Needs you (B4b). Never a cleared shell: a bot has no passkey.
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { FileCode01, Plus, UserCheck01 } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { BotSecret } from '@gitspace/protocol/rpc-contract';
import { botSecretSubject, ruleLine, SecretRuleSchema, type SecretRule } from '@gitspace/protocol/secret-rules';
import type { rpcClient } from '../rpc-client.js';
import { ChoiceCards, FlowDialog, FlowError, FlowSuccess, Hint, Note, refusalOf, Row, Rows, Section } from './team-kit.js';

export interface BotSecretsApi {
  list(): Promise<readonly BotSecret[]>;
  set(name: string, description: string, value: string): Promise<BotSecret>;
  remove(name: string): Promise<void>;
  setRule(name: string, rule: SecretRule): Promise<BotSecret>;
}

async function settled<T>(request: Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>): Promise<T> {
  const result = await request;
  if (result.status === 'error') throw result.error;
  return result.value;
}

/** `secrets.bot.*` through `client`, a client acting for the bot (`botRpcClient`). */
export function botSecretsApi(client: typeof rpcClient): BotSecretsApi {
  return {
    list: () => settled(client.secrets.bot.list({})),
    set: (name, description, value) => settled(client.secrets.bot.set({ name, description, value })),
    remove: async (name) => { await settled(client.secrets.bot.delete({ name })); },
    setRule: (name, rule) => settled(client.secrets.bot.rule.set({ name, rule })),
  };
}

/** What a rule's delivery does for a bot today. */
function deliveryNote(rule: SecretRule, bot: string): string {
  return rule.delivery.kind === 'sponsor'
    ? `Each use asks its sponsor in Needs you and waits until they approve it with a passkey; an approval covers that one use of ${bot}’s.`
    : `Approved scripts ${bot}’s turns run get it; nothing else in the workspace does.`;
}

type Open = { kind: 'add' } | { kind: 'replace'; entry: BotSecret } | { kind: 'rule'; entry: BotSecret };

export function BotSecretsPage({ api, bot, sponsor }: { api: BotSecretsApi; bot: string; sponsor: string }) {
  const [entries, setEntries] = useState<readonly BotSecret[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async (): Promise<void> => {
    try { setEntries(await api.list()); setError(null); }
    catch (cause) { setError(refusalOf(cause, `Read ${bot}’s secrets`)); }
  };
  useEffect(() => { void refresh(); }, [api]);
  const line = (entry: BotSecret): string => ruleLine(botSecretSubject('bot', entry.name), SecretRuleSchema.parse(entry.rule), { person: () => bot, project: (id) => id, projectRole: (id) => id });
  const remove = async (entry: BotSecret): Promise<void> => {
    if (!window.confirm(`Delete ${bot}’s ${entry.name}? Its scripts no longer get it.`)) return;
    setBusy(true);
    try { await api.remove(entry.name); await refresh(); }
    catch (cause) { setError(refusalOf(cause, `Delete ${entry.name}`)); }
    finally { setBusy(false); }
  };
  const saved = (next: BotSecret): void => {
    setEntries((current) => [...(current ?? []).filter((entry) => entry.name !== next.name), next].sort((left, right) => left.name < right.name ? -1 : 1));
  };
  return <>
    {error ? <FlowError>{error}</FlowError> : null}
    <Section title="Its own secrets"
      description={`${bot}’s own, from its own accounts: used only by turns it starts, never by ${sponsor}’s. Values are write-only: nobody sees them again, not even whoever added them. Each one’s rule picks whether only while ${bot} holds the workspace, and how it’s delivered: only to approved scripts its turns run, or once ${sponsor} approves each use with a passkey (each use asks ${sponsor} in Needs you and waits; an approval covers that one use). Never a cleared shell: a bot has no passkey. Its sponsor, Owners and Admins manage them.`}
      actions={<Button variant="primary" leadingIcon={Plus} disabled={busy} onClick={() => setOpen({ kind: 'add' })}>Add secret</Button>}>
      {entries === null ? <Hint>Loading…</Hint> : entries.length ? <Rows label={`${bot}’s secrets`}>{entries.map((entry, index) => <Row key={entry.name} index={index}
        title={<code className="font-mono">{entry.name}</code>}
        description={entry.description}
        extra={<span className="mt-1 flex flex-col gap-0.5 text-caption">
          <span data-bot-secret-rule={entry.name} className="text-foreground">{line(entry)}</span>
          {entry.rule.delivery.kind === 'sponsor' ? <span data-bot-secret-waits={entry.name} className="text-muted-foreground">{deliveryNote(SecretRuleSchema.parse(entry.rule), bot)}</span> : null}
          <span className="text-muted-foreground">Revision {entry.revision} · {new Date(entry.updatedAt).toLocaleString()}</span>
        </span>}>
        <Button variant="ghost" disabled={busy} onClick={() => setOpen({ kind: 'rule', entry })}>Edit rule</Button>
        <Button variant="ghost" disabled={busy} onClick={() => setOpen({ kind: 'replace', entry })}>Replace</Button>
        <Button variant="ghost" disabled={busy} aria-label={`Delete ${bot}’s ${entry.name}`} onClick={() => void remove(entry)}>Delete</Button>
      </Row>)}</Rows> : <Note>{bot} has no secrets of its own yet.</Note>}
    </Section>
    {open?.kind === 'add' ? <AddBotSecretFlow api={api} bot={bot} sponsor={sponsor} taken={(entries ?? []).map((entry) => entry.name)} onSaved={saved} onClose={() => setOpen(null)} /> : null}
    {open?.kind === 'replace' ? <ReplaceDialog entry={open.entry} bot={bot} onClose={() => setOpen(null)}
      send={async (description, value) => { saved(await api.set(open.entry.name, description, value)); }} /> : null}
    {open?.kind === 'rule' ? <RuleDialog entry={open.entry} bot={bot} sponsor={sponsor} onClose={() => setOpen(null)}
      send={async (rule) => { saved(await api.setRule(open.entry.name, rule)); }} /> : null}
  </>;
}

/** Whether only while the bot holds the workspace, and its delivery: the rule's choices for a bot's secret. */
function RuleFields({ bot, sponsor, holding, setHolding, kind, setKind }: {
  bot: string; sponsor: string; holding: boolean; setHolding(next: boolean): void; kind: 'scripts' | 'sponsor'; setKind(next: 'scripts' | 'sponsor'): void;
}) {
  return <>
    <ChoiceCards label="Delivery" value={kind} onChange={(id) => setKind(id === 'sponsor' ? 'sponsor' : 'scripts')} choices={[
      { id: 'scripts', title: 'Only to approved scripts', icon: FileCode01, detail: `Approved scripts ${bot}’s turns run get it.` },
      { id: 'sponsor', title: `Once ${sponsor} approves each use`, icon: UserCheck01, detail: `Each use asks ${sponsor} in Needs you and waits until they approve it with a passkey; an approval covers that one use.` },
    ]} />
    <Switch label={`Only while ${bot} holds the workspace`} checked={holding} onToggle={() => setHolding(!holding)} />
  </>;
}

function ruleOf(holding: boolean, kind: 'scripts' | 'sponsor'): SecretRule {
  return { accountRoles: [], projectRoles: [], whileHolding: holding, delivery: { kind }, shellForbidden: false };
}

const STEPS = ['Secret', 'Value', 'Delivery'];

/** Add a secret to the bot: its name and what it unlocks, the value (write-only), then its rule. */
function AddBotSecretFlow({ api, bot, sponsor, taken, onSaved, onClose }: { api: BotSecretsApi; bot: string; sponsor: string; taken: readonly string[]; onSaved(entry: BotSecret): void; onClose(): void }) {
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [unlocks, setUnlocks] = useState('');
  const [value, setValue] = useState('');
  const [holding, setHolding] = useState(true);
  const [kind, setKind] = useState<'scripts' | 'sponsor'>('scripts');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<BotSecret | null>(null);
  const typed = name.trim();
  const next = async (): Promise<void> => {
    setError(null);
    if (step === 0) {
      if (!/^[A-Z][A-Z0-9_]*$/u.test(typed)) { setError('Name the variable it lands in, in UPPER_SNAKE_CASE, like NPM_PUBLISH_TOKEN'); return; }
      if (taken.includes(typed)) { setError(`${bot} already has ${typed}: replace it from its row, or pick another name`); return; }
      if (!unlocks.trim()) { setError(`Say what it unlocks: ${sponsor} reads this when approving a use`); return; }
    }
    if (step === 1 && !value) { setError('Paste the secret value'); return; }
    if (step < 2) { setStep(step + 1); return; }
    setBusy(true);
    try {
      await api.set(typed, unlocks.trim(), value);
      const saved = await api.setRule(typed, ruleOf(holding, kind));
      onSaved(saved);
      setDone(saved);
    } catch (cause) { setError(refusalOf(cause, `Add ${typed}`)); }
    finally { setBusy(false); }
  };
  return <FlowDialog id="bot-secret-add" title={done ? `${typed} is ${bot}’s` : `Add a secret to ${bot}`} description={done ? undefined : `${bot}’s own: write-only once added, used only by turns it starts.`}
    steps={STEPS} step={step} done={done !== null} onClose={() => { if (!busy) onClose(); }}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      {step > 0 ? <Button variant="ghost" disabled={busy} onClick={() => { setError(null); setStep(step - 1); }}>Back</Button> : null}
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void next()}>{step === 2 ? 'Add secret' : 'Next'}</Button>
    </>}>
    {done ? <FlowSuccess title={ruleLine(botSecretSubject('bot', done.name), SecretRuleSchema.parse(done.rule), { person: () => bot, project: (id) => id, projectRole: (id) => id })}>{deliveryNote(SecretRuleSchema.parse(done.rule), bot)}</FlowSuccess>
      : step === 0 ? <>
        <InputGroup className="w-full">
          <InputField index={0} label="Variable" placeholder="NPM_PUBLISH_TOKEN" value={name} onChange={setName} autoFocus />
          <InputField index={1} label="What it unlocks" placeholder="npm publish for @crumbco/* packages" value={unlocks} onChange={setUnlocks} />
        </InputGroup>
        <Hint>Approved scripts get it as ${typed || 'NAME'}; it never lands in the repository or the transcript.</Hint>
      </> : step === 1 ? <>
        <InputGroup className="w-full"><InputField index={0} type="password" autoComplete="new-password" label="Secret value" value={value} onChange={setValue} autoFocus /></InputGroup>
        <Hint>Encrypted at rest; nobody sees it again, not even you. Replace it from its row.</Hint>
      </> : <RuleFields bot={bot} sponsor={sponsor} holding={holding} setHolding={setHolding} kind={kind} setKind={setKind} />}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

function ReplaceDialog({ entry, bot, send, onClose }: { entry: BotSecret; bot: string; send(description: string, value: string): Promise<void>; onClose(): void }) {
  const [unlocks, setUnlocks] = useState(entry.description);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    if (!value) { setError(`Paste ${bot}’s new ${entry.name}.`); return; }
    setBusy(true);
    try { await send(unlocks, value); onClose(); }
    catch (cause) { setError(refusalOf(cause, `Replace ${entry.name}`)); setBusy(false); }
  };
  return <FlowDialog id="bot-secret-replace" title={`Replace ${bot}’s ${entry.name}`} description="Its rule stays as it is." onClose={onClose}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save</Button></>}>
    <InputGroup className="w-full">
      <InputField index={0} label="What it unlocks" value={unlocks} onChange={setUnlocks} />
      <InputField index={1} label={`New ${entry.name}`} type="password" autoComplete="new-password" value={value} onChange={setValue} autoFocus />
    </InputGroup>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

function RuleDialog({ entry, bot, sponsor, send, onClose }: { entry: BotSecret; bot: string; sponsor: string; send(rule: SecretRule): Promise<void>; onClose(): void }) {
  const current = SecretRuleSchema.parse(entry.rule);
  const [holding, setHolding] = useState(current.whileHolding);
  const [kind, setKind] = useState<'scripts' | 'sponsor'>(current.delivery.kind === 'sponsor' ? 'sponsor' : 'scripts');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    setBusy(true);
    try { await send(ruleOf(holding, kind)); onClose(); }
    catch (cause) { setError(refusalOf(cause, `Save ${entry.name}’s rule`)); setBusy(false); }
  };
  return <FlowDialog id="bot-secret-rule" title={`Rule · ${entry.name}`} description={`Only turns ${bot} starts use it.`} onClose={onClose}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save</Button></>}>
    <RuleFields bot={bot} sponsor={sponsor} holding={holding} setHolding={setHolding} kind={kind} setKind={setKind} />
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
