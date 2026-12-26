// What the inference pages and their dialogs draw with: choosing a model with its provider, the list of allowed models,
// what a change stops, and a text area with its label.
import { Button, Select, SelectContent, SelectItem, SelectTrigger, useShape } from '@gitspace/ui';
import { useState, type ReactNode } from 'react';
import { StatusDot } from '../GitSpaceShell.js';
import { ModelCombobox } from '../ModelCombobox.js';
import type { AutomationsRead } from './inference-accounts.js';
import { places, ticked, tokensText, type Catalog, type ListedProvider, type Lost, type NamedModel } from './inference-model.js';
import { Callout, FlowError, Hint, Note, RowField } from './team-kit.js';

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

/** A provider with more models than this folds those not ticked, once there are more than `SPARE` of them. */
const LONG_LIST = 6;
const SPARE = 3;
/** The models of `groups` with a tick for each and one for all of a provider. `tidy`: a provider with nothing ticked
 * folds too. `onTick` is told what is ticked of a provider then. */
export function AllowList({ groups, find, tidy = false, onTick }: { groups: readonly ListedProvider[]; find: string; tidy?: boolean; onTick(provider: string, model: string | null, on: readonly string[] | 'all'): void }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const seek = find.trim().toLowerCase();
  const shown = groups.flatMap((group) => {
    const { provider, on } = group, fits = provider.models.filter((model) => `${model.name} ${model.id} ${provider.name}`.toLowerCase().includes(seek));
    if (seek && !fits.length) return [];
    const rest = fits.filter((model) => !on.includes(model.id)), folds = !seek && ((tidy && !on.length && fits.length > 0) || (provider.models.length > LONG_LIST && rest.length > SPARE)), unfolded = open.has(provider.id);
    return [{ group, rest: rest.length, folds, unfolded, models: folds && !unfolded ? fits.filter((model) => on.includes(model.id)) : fits }];
  });
  const box = 'size-[15px] shrink-0 accent-[#6B97FF]';
  return <div role="group" aria-label="Allowed models" className="flex max-w-2xl flex-col">
    {shown.length ? null : <Note>No model matches.</Note>}
    {shown.map(({ group, rest, folds, unfolded, models }) => {
      const { provider, on, whole } = group;
      return <div key={provider.id} data-allow={provider.id} className="border-t border-border py-2 first:border-t-0 first:pt-0">
        <div className="flex min-h-8 items-center gap-2.5">
          <label className="flex min-w-0 cursor-pointer items-center gap-2.5 text-body font-semibold text-foreground">
            <input type="checkbox" className={box} aria-label={`All of ${provider.name}${whole ? '' : `, ${on.length} of ${provider.models.length} now`}`} checked={whole} ref={(input) => { if (input) input.indeterminate = !whole && on.length > 0; }}
              onChange={() => onTick(provider.id, null, ticked(group, null))} />
            <span className="truncate">{provider.name}</span>
          </label>
          <span className="flex-1 text-caption text-muted-foreground">{whole ? 'All, and new ones' : on.length ? `${on.length} of ${provider.models.length}` : ''}</span>
          {folds ? <Button variant="ghost" size="compact" aria-expanded={unfolded} aria-label={`${unfolded ? 'Hide' : 'Show'} the ${provider.name} models not ticked`} onClick={() => setOpen((now) => { const next = new Set(now); if (!next.delete(provider.id)) next.add(provider.id); return next; })}>{unfolded ? 'Show fewer' : `Show ${rest}${on.length ? ' more' : ''}`}</Button> : null}
        </div>
        {models.map((model) => <label key={model.id} className="ml-[25px] flex cursor-pointer items-baseline gap-2.5 py-1 text-body text-foreground max-md:py-1.5">
          <input type="checkbox" className={`${box} self-center`} aria-label={`${model.name} · ${provider.name}`} checked={on.includes(model.id)} onChange={() => onTick(provider.id, model.id, ticked(group, model.id))} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{model.name}</span>
          <span className="text-caption text-muted-foreground">{[model.contextWindow === null ? null : `${tokensText(model.contextWindow)} tokens`, model.images ? null : 'can’t see images'].filter((part) => part !== null).join(', ')}</span>
        </label>)}
      </div>;
    })}
  </div>;
}
/** The search over a list of models, once it is long enough to need one. */
export function FindModel({ models, value, onChange }: { models: number; value: string; onChange(value: string): void }) {
  return models > 8 || value ? <RowField className="w-80 max-md:w-full" label="Find a model or provider" placeholder="Find a model or provider" value={value} onChange={onChange} /> : null;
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

export function TextArea({ label, value, onChange, hint, error, placeholder, rows = 2, mono = false }: { label: string; value: string; onChange(value: string): void; hint?: ReactNode; error?: string | null; placeholder?: string; rows?: number; mono?: boolean }) {
  const shape = useShape();
  return <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">{label}
    <textarea rows={rows} value={value} placeholder={placeholder} aria-invalid={error ? true : undefined} onChange={(event) => onChange(event.currentTarget.value)} className={`${shape.input} w-full border border-border bg-surface-2 p-2 font-normal text-foreground ${mono ? 'font-mono text-caption' : 'text-body'}`} />
    {error ? <FlowError>{error}</FlowError> : hint ? <span className="text-caption font-normal text-muted-foreground">{hint}</span> : null}
  </label>;
}
/** A choice with its label over it, in a dialog. */
export function Labelled({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1.5"><span className="text-body font-medium text-foreground">{label}</span>{children}{error ? <FlowError>{error}</FlowError> : hint ? <Hint>{hint}</Hint> : null}</div>;
}
