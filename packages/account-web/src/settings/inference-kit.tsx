// What the inference pages and their dialogs draw with: choosing a model with its provider, and what a change stops.
import { Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import type { ReactNode } from 'react';
import { StatusDot } from '../GitSpaceShell.js';
import { ModelCombobox } from '../ModelCombobox.js';
import type { AutomationsRead } from './inference-accounts.js';
import { places, type Catalog, type Lost, type NamedModel } from '@gitspace/protocol/inference-model';
import { Callout, FlowError, Hint, Note } from './team-kit.js';

/** A line of text that something is wrong, its dot beside the first line. */
export function Warned({ children }: { children: ReactNode }) {
  return <span className="flex items-start gap-1.5 text-foreground"><span className="flex h-[1lh] shrink-0 items-center"><StatusDot color="orange" /></span><span>{children}</span></span>;
}

/** What the menu calls a choice whose id is empty: it takes an empty value for nothing chosen, and shows “Select…”. */
const EMPTY = 'empty-choice';

/** A menu of a few choices. `size`: its height where the place around it sets none. */
export function Choose<Id extends string>({ label, value, choices, disabled, className = 'w-full', size, onChange }: { label: string; value: Id; choices: readonly { id: Id; label: string; disabled?: boolean }[]; disabled?: boolean; className?: string; size?: 'compact'; onChange(id: Id): void }) {
  return <Select value={value || EMPTY} size={size} disabled={disabled} onValueChange={(next) => { const picked = choices.find(({ id }) => (id || EMPTY) === next); if (picked && picked.id !== value) onChange(picked.id); }}>
    <SelectTrigger aria-label={label} className={`min-w-0 ${className}`} />
    <SelectContent>{choices.map((choice, index) => <SelectItem key={choice.id} value={choice.id || EMPTY} index={index} disabled={choice.disabled}>{choice.label}</SelectItem>)}</SelectContent>
  </Select>;
}

/**
 * Chooses a model among `models`, by typing or from the list, after `first`'s own choices. `value` '' shows `none`. One
 * that is no longer among them stays, said to be `not allowed`. `short`: the place shows the provider beside the choice.
 * `can`: whether a provider is connected, where only one that is can answer.
 */
export function ModelSelect({ label, value, models, catalog, none, first = [], short = false, can, disabled, onChange }: {
  label: string; value: string; models: readonly NamedModel[]; catalog: Catalog; none: string; first?: readonly { value: string; label: string }[]; short?: boolean; can?(provider: string): boolean; disabled?: boolean; onChange(value: string): void;
}) {
  const lost = value !== '' && !models.some(({ id }) => id === value) && !first.some((choice) => choice.value === value);
  const options = [
    ...first,
    ...(lost ? [{ value, label: `${short ? catalog.model(value).name : catalog.full(value)} · not allowed` }] : []),
    ...models.map((model) => {
      const provider = catalog.provider(model.provider).name, out = can !== undefined && !can(model.provider);
      return { value: model.id, label: short ? model.name : catalog.full(model.id), ...(short ? { provider } : {}), ...(out ? { unavailable: 'not connected', disabled: true } : {}) };
    }),
  ];
  return <ModelCombobox ariaLabel={label} options={options} value={value} placeholder={none} disabled={disabled} size="compact" onValueChange={(next) => { if (next !== value) onChange(next); }} />;
}
/** A model with its provider under it. */
export function ModelText({ catalog, model }: { catalog: Catalog; model: string }) {
  const named = catalog.model(model);
  return <span className="flex min-w-0 flex-col"><span className="truncate text-foreground">{named.name}</span><span className="truncate text-caption text-muted-foreground">{catalog.provider(named.provider).name}</span></span>;
}

/** What a change stops or changes, a line each: who, and what then. */
export function LostList({ title, lost }: { title: string; lost: readonly Lost[] }) {
  return <div className="flex flex-col gap-1">
    <span className="text-body font-medium text-foreground">{title}</span>
    <ul className="flex flex-col">{lost.map(({ who, then, stops }, index) => <li key={`${who}:${index}`} className="flex items-baseline justify-between gap-4 border-t border-border py-1.5 text-body first:border-t-0">
      <span className="flex min-w-0 items-center gap-1.5 text-foreground">{stops ? <StatusDot color="orange" /> : null}{who}</span><span className="text-right text-caption text-muted-foreground">{then}</span>
    </li>)}</ul>
  </div>;
}
/** What stops, in sentences, where someone is about to do it. */
export function StopsNote({ lines }: { lines: readonly string[] }) {
  const [first, ...rest] = [...new Set(lines)];
  return first === undefined ? null : <Callout warn title={first}>{rest.map((line) => <span key={line}>{line}</span>)}</Callout>;
}
/** Says which projects' automations a dialog could not count in, or that they are still being read. */
export function AutomationsNote({ read, nameOf }: { read: AutomationsRead | null; nameOf(projectId: string): string }) {
  if (read === null) return <Hint>Checking which automations this touches…</Hint>;
  return read.missing.length ? <Hint>GitSpace couldn’t read the automations of {places(read.missing.map(nameOf))}, so they aren’t counted here.</Hint> : null;
}

/** A choice with its label over it, in a dialog. */
export function Labelled({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1.5"><span className="text-body font-medium text-foreground">{label}</span>{children}{error ? <FlowError>{error}</FlowError> : hint ? <Hint>{hint}</Hint> : null}</div>;
}
