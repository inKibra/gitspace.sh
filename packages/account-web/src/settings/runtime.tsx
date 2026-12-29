// Team › Runtime: how every agent in the team runs, in three groups, each setting with a plain sentence. A menu saves at
// once; a number saves when its field is left, or on Enter. First-run setup shows the same rows on its Advanced step.
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { runtimeSettingValueSchema, type RuntimeSettingValue } from '@gitspace/protocol';
import { inferenceSettingSection } from '@gitspace/protocol/inference';
import { useEffect, useRef, useState } from 'react';
import { StatusDot } from '../GitSpaceShell.js';
import { navigateProductUrl } from '../routes.js';
import type { RuntimeSettingView } from './props.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { makeChange, type ChangeLine } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { Note, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

/** What each setting does, by its path. */
const HELP: Readonly<Record<string, string>> = {
  'compaction.enabled': 'Sums up a long conversation so it still fits the model.',
  'compaction.reserveTokens': 'Room kept free for the model’s answer.',
  'compaction.keepRecentTokens': 'How much of the newest conversation is kept word for word.',
  'compaction.backgroundTokens': 'How early the summing up starts, while the agent works on.',
  'retry.enabled': 'Tries again when a model or the network fails for a moment.',
  'retry.maxRetries': 'From 0 to 10.',
  'retry.baseDelayMs': 'The wait before the first try. It doubles with each one.',
  'retry.maxAgentDelayMs': 'The longest wait between two tries.',
  toolExecution: 'Whether an agent may use several tools at once.',
  steeringMode: 'Messages sent while an agent works: all together, or one at each stop.',
  followUpMode: 'Messages waiting for it to finish: all together, or one after the other.',
};
const CHOICE_LABEL: Readonly<Record<string, string>> = { all: 'All together', 'one-at-a-time': 'One at a time', parallel: 'In parallel', sequential: 'One after the other' };
/** The groups, each by how its settings' paths start; what fits none is in the last. */
const GROUPS: ReadonlyArray<{ title: string; start: string }> = [{ title: 'Long conversations', start: 'compaction.' }, { title: 'When something fails', start: 'retry.' }, { title: 'How agents take work', start: '' }];
const UNSET = 'default';

function valueOfSetting(item: RuntimeSettingView): RuntimeSettingValue {
  return runtimeSettingValueSchema.parse(JSON.parse(item.valueJson));
}

/** The settings, in their groups. `onSet` rejects with why a value was refused. */
export function RuntimeSettings({ items, line, onSet }: { items: readonly RuntimeSettingView[]; line: ChangeLine; onSet(path: string, value: RuntimeSettingValue): Promise<void> }) {
  // An Undo pressed later saves over the settings of that moment.
  const latest = useRef(onSet);
  latest.current = onSet;
  const shared = items.filter((item) => inferenceSettingSection(item.path) === null && !item.credential);
  const set = (item: RuntimeSettingView, value: RuntimeSettingValue) => makeChange(line, `Save ${item.label}`, () => latest.current(item.path, value), `${item.label} is ${value === null ? 'back to the runtime’s default' : 'saved'}.`, () => latest.current(item.path, valueOfSetting(item)));
  return <>{GROUPS.map(({ title, start }, index) => {
    const rows = shared.filter((item) => item.path.startsWith(start) && !GROUPS.slice(0, index).some((earlier) => item.path.startsWith(earlier.start)));
    return rows.length ? <Section key={title} title={title}><Rows label={title}>{rows.map((item) => <SettingRow key={item.path} item={item} onSet={(value) => set(item, value)} />)}</Rows></Section> : null;
  })}</>;
}

/** One setting. `onSet` answers why its value was refused, or null. */
function SettingRow({ item, onSet }: { item: RuntimeSettingView; onSet(value: RuntimeSettingValue): Promise<string | null> }) {
  const [saving, setSaving] = useState(false);
  const save = async (value: RuntimeSettingValue) => { setSaving(true); const refusal = await onSet(value); setSaving(false); return refusal; };
  return <Row title={item.label} description={HELP[item.path] ?? item.description}>
    {item.kind === 'number' ? <NumberField item={item} disabled={saving} onSet={save} /> : <ChoiceField item={item} disabled={saving} onSet={save} />}
  </Row>;
}

function ChoiceField({ item, disabled, onSet }: { item: RuntimeSettingView; disabled: boolean; onSet(value: RuntimeSettingValue): void }) {
  const value = valueOfSetting(item);
  const choices = item.kind === 'boolean' ? [{ id: 'true', label: 'Enabled' }, { id: 'false', label: 'Disabled' }] : item.options.map((id) => ({ id, label: CHOICE_LABEL[id] ?? id }));
  // A setting with a default of GitSpace's own shows that one as its value: there is nothing else to fall back to.
  const options = item.defaultJson === undefined ? [{ id: UNSET, label: 'Use runtime default' }, ...choices] : choices;
  return <Select value={value === null ? UNSET : String(value)} disabled={disabled} onValueChange={(next) => onSet(next === UNSET ? null : item.kind === 'boolean' ? next === 'true' : next)}>
    <SelectTrigger aria-label={item.label} />
    <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent>
  </Select>;
}

/** A refused number stays in its field with the reason under it. */
function NumberField({ item, disabled, onSet }: { item: RuntimeSettingView; disabled: boolean; onSet(value: RuntimeSettingValue): Promise<string | null> }) {
  const value = valueOfSetting(item);
  const saved = value === null ? '' : String(value);
  const [text, setText] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setText(saved); setError(null); }, [saved]);
  const save = async () => {
    const typed = text.trim();
    if (typed === saved || disabled) return;
    if (typed !== '' && !/^\d+$/u.test(typed)) { setError('Type a whole number, or leave it empty.'); return; }
    setError(await onSet(typed === '' ? null : Number(typed)));
  };
  return <form onSubmit={(event) => { event.preventDefault(); void save(); }} onBlur={() => void save()}>
    <RowField className="w-44" label={item.label} placeholder={item.defaultJson === undefined ? 'Runtime default' : `${item.defaultJson} (default)`} value={text} error={error} onChange={(next) => { setText(next); setError(null); }} />
  </form>;
}

export function RuntimePage({ heading, runtimeSettings, runtimeGeneration, runtimeSync, onSetRuntimeSetting }: Pick<SettingsPageProps, 'runtimeSettings' | 'runtimeGeneration' | 'runtimeSync' | 'onSetRuntimeSetting'> & { heading: SettingsHeading }) {
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Save the setting'));
  const setup = () => {
    const url = new URL(window.location.href);
    url.searchParams.set('mode', 'onboarding');
    navigateProductUrl(url);
  };
  return <SettingsCanvas {...heading} line={line} actions={<RuntimeState runtimeSync={runtimeSync} runtimeGeneration={runtimeGeneration} />}>
    <div className="flex flex-col gap-8">
      <Note>A change saves at once, and counts for conversations opened after it. Left empty, a setting follows the runtime’s own default.</Note>
      <RuntimeSettings items={runtimeSettings} line={{ said, failed }} onSet={onSetRuntimeSetting} />
      <Section title="First-run setup"><Rows label="First-run setup">
        <Row title="Run setup again" description="Profile, machine, inference, voice, advanced settings, Git and new work, from the start. It keeps what you have."><Button variant="tertiary" size="compact" onClick={setup}>Open setup…</Button></Row>
      </Rows></Section>
    </div>
  </SettingsCanvas>;
}

/** Whether the settings are the cloud's, and their generation. */
export function RuntimeState({ runtimeSync, runtimeGeneration }: Pick<SettingsPageProps, 'runtimeSync' | 'runtimeGeneration'>) {
  const synced = runtimeSync.status === 'synced';
  return <span role={runtimeSync.status === 'error' ? 'alert' : undefined} className="inline-flex items-center gap-1.5 text-caption text-muted-foreground"><StatusDot color={synced ? 'green' : 'orange'} />{synced ? `Synced · generation ${runtimeGeneration}` : runtimeSync.message ?? 'Not synced yet'}</span>;
}
