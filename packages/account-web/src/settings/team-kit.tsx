// The pieces the Settings pages draw with: titled sections that say why they read only, one box of rows with their
// controls at the right, actions a viewer may not take (visible, dimmed, saying why), and the dialog frame their
// changes run in, with an optional step indicator, one-of cards, many-of chips, a summary, an error line and a success
// panel.
import {
  Badge, Button, Card, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  InputField, InputGroup, Tooltip, type IconComponent,
} from '@gitspace/ui';
import { Check, CheckCircle } from '@untitledui/icons';
import { useState, type ComponentProps, type ComponentType, type ReactNode } from 'react';
import { isTaggedError } from 'result-rpc';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { refusalMessage } from '../rpc-refusal.js';
import { partId } from './frame.js';

/** A refusal's own words: the server's message when it gave one, else what failed. */
export function refusalOf(error: unknown, operation: string): string {
  if (isTaggedError(error) && error.data !== null && typeof error.data === 'object' && 'message' in error.data && typeof error.data.message === 'string' && error.data.message.trim()) return error.data.message;
  return refusalMessage(error) ?? rpcErrorMessage(error, operation);
}

/** `part`: the part of a long page this is, which the page's index (`PartIndex`) and its address lead to. */
export function Section({ title, part, description, scope, readOnly, actions, children }: { title: ReactNode; part?: string; description?: ReactNode; scope?: 'Team' | 'Project'; readOnly?: string | null; actions?: ReactNode; children: ReactNode }) {
  return <section className="flex flex-col gap-3" aria-label={typeof title === 'string' ? title : undefined}>
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={part === undefined ? undefined : partId(part)} tabIndex={part === undefined ? undefined : -1} className={`flex items-center gap-2 font-semibold text-foreground outline-none ${part === undefined ? 'text-subtitle' : 'scroll-mt-16 text-[18px]'}`}>{title}{scope ? <Badge size="compact" color={scope === 'Project' ? 'teal' : 'gray'}>{scope}</Badge> : null}
          {readOnly ? <Tooltip content={readOnly}><span data-read-only={readOnly}><Badge size="compact" color="amber">Read only</Badge></span></Tooltip> : null}</h2>
        {description ? <p className="max-w-3xl text-caption text-muted-foreground [text-wrap:pretty]">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
    {children}
  </section>;
}

export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return <CardGroup orientation="inline" border="outlined" proximityHover={false} aria-label={label} className="bg-card">{children}</CardGroup>;
}
/** A row: its text takes the room it needs and its controls sit at the right, wrapping under the text when narrow.
 * `marked`: the one the address names (`?item=`), as `ItemList` marks its open row. */
export function Row({ title, description, extra, children, index, marked = false }: { title: ReactNode; description?: ReactNode; extra?: ReactNode; children?: ReactNode; index?: number; marked?: boolean }) {
  return <Card size="compact" index={index} data-open={marked || undefined} className={`flex-wrap gap-y-0 ${marked ? 'bg-hover shadow-[inset_2px_0_0_var(--foreground)]' : ''}`}>
    <CardHeader className="min-w-0 basis-64 grow break-words [overflow-wrap:anywhere]"><CardTitle>{title}</CardTitle>{description ? <CardDescription>{description}</CardDescription> : null}{extra}</CardHeader>
    {children ? <CardFooter className="flex-wrap justify-end gap-2 py-1.5 max-md:ml-0 max-md:w-full max-md:justify-start max-md:pb-2.5 max-md:pt-0">{children}</CardFooter> : null}
  </Card>;
}

/** A button the viewer may be refused: with a reason it stays visible but disabled, and its tooltip says why. */
export function Act({ reason, children, ...props }: ComponentProps<typeof Button> & { reason: string | null }) {
  if (!reason) return <Button {...props}>{children}</Button>;
  return <Tooltip content={reason}><span data-refused={reason}><Button {...props} disabled>{children}</Button></span></Tooltip>;
}

/** A person's name as a record shows it: `name` as the record resolved it, so a removed person keeps theirs, marked
 * Removed when `person` (their current row) says so; “(you)” for the viewer. */
export function UserName({ name, person, you = false }: { name: string; person?: PersonView; you?: boolean }) {
  return <span className="inline-flex items-center gap-1.5" data-user-name={person?.principalId}>
    <span>{name}{you ? ' (you)' : ''}</span>{person?.status === 'removed' ? <Badge size="compact" color="gray">Removed</Badge> : null}
  </span>;
}

export function Pill({ children, tone = 'gray' }: { children: ReactNode; tone?: 'gray' | 'blue' | 'violet' | 'amber' }) {
  return <Badge size="compact" color={tone}>{children}</Badge>;
}
export function Note({ children }: { children: ReactNode }) {
  return <p className="max-w-3xl text-caption text-muted-foreground [text-wrap:pretty]">{children}</p>;
}
/** What someone has to know about the thing they opened, over its details. `warn`: it is theirs to act on. */
export function Callout({ title, warn = false, actions, children }: { title: ReactNode; warn?: boolean; actions?: ReactNode; children?: ReactNode }) {
  return <div role={warn ? 'alert' : 'note'} className={`flex flex-col items-start gap-2 rounded-xl px-3 py-2.5 text-body text-foreground [overflow-wrap:anywhere] ${warn ? 'bg-[color-mix(in_oklab,var(--warning)_12%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]' : 'bg-muted'}`}>
    <strong className="font-medium">{title}</strong>
    {children}
    {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
  </div>;
}

/** A change's dialog. `id` lands on the content as `data-flow`. With `steps`, a step indicator heads the body; `done`
 * marks every step finished (the success state). */
export function FlowDialog({ id, title, description, steps, step = 0, done = false, wide = false, onClose, children, footer }: {
  id: string; title: ReactNode; description?: ReactNode; steps?: readonly string[]; step?: number; done?: boolean; wide?: boolean; onClose(): void; children: ReactNode; footer: ReactNode;
}) {
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent size={wide ? 'lg' : 'sm'} data-flow={id} data-flow-step={done ? 'done' : String(step)} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader><DialogTitle>{title}</DialogTitle>{description ? <DialogDescription>{description}</DialogDescription> : null}</DialogHeader>
      {steps ? <StepIndicator steps={steps} current={step} done={done} /> : null}
      <div className="flex flex-col gap-4">{children}</div>
      {/* A long dialog scrolls under its buttons. */}
      <DialogFooter className="sticky -bottom-6 z-10 -mx-6 -mb-6 mt-3 flex-wrap bg-inherit px-6 pb-6 pt-3">{footer}</DialogFooter>
    </DialogContent>
  </Dialog>;
}
/** A dialog that makes one change. `act` makes it, and answers why it was refused, or null once it is made and the dialog
 * closed; it never rejects. The dialog can be closed while the change runs, so whoever opened it also says how it went.
 * `ready`: the change can be made as it is filled in. `busyText`: what it does meanwhile, for one that takes long. */
export function ActionDialog({ id, title, description, label, ready = true, act, close = 'Cancel', onClose, busyText, children }: {
  id: string; title: string; description?: ReactNode; label: string; ready?: boolean; act(): Promise<string | null>; close?: string; onClose(): void; busyText?: string; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setRefusal(null);
    setRefusal(await act());
    setBusy(false);
  };
  return <FlowDialog id={id} title={title} description={description} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>{busy ? 'Close' : close}</Button>
    <Button variant="primary" loading={busy} disabled={busy || !ready} onClick={() => void go()}>{label}</Button>
  </>}>
    {children}
    {busy && busyText ? <p role="status" className="text-caption text-muted-foreground">{busyText}</p> : null}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
  </FlowDialog>;
}

function StepIndicator({ steps, current, done }: { steps: readonly string[]; current: number; done: boolean }) {
  return <ol aria-label="Steps" className="-mt-1 mb-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption">
    {steps.map((label, index) => {
      const finished = done || index < current;
      const active = !done && index === current;
      return <li key={label} aria-current={active ? 'step' : undefined} className="flex items-center gap-1.5">
        {index > 0 ? <span aria-hidden className="h-px w-3 bg-border" /> : null}
        <span className={`flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${active ? 'bg-foreground text-background' : finished ? 'bg-[color-mix(in_oklab,#17b26a_18%,transparent)] text-[#067647]' : 'bg-muted text-muted-foreground'}`}>
          {finished ? <Check width={12} height={12} strokeWidth={2.5} /> : index + 1}
        </span>
        <span className={active ? 'font-medium text-foreground' : 'text-muted-foreground'}>{label}</span>
      </li>;
    })}
  </ol>;
}

export function FlowError({ children }: { children: ReactNode }) {
  return <p role="alert" data-flow-error="" className="text-caption text-destructive [overflow-wrap:anywhere]">{children}</p>;
}
export function Hint({ children }: { children: ReactNode }) {
  return <p className="text-caption text-muted-foreground">{children}</p>;
}
export function FlowSuccess({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return <div role="status" data-flow-success="" className="flex items-start gap-3 rounded-xl bg-[color-mix(in_oklab,#17b26a_8%,transparent)] px-3 py-3 shadow-[inset_0_0_0_1px_color-mix(in_oklab,#17b26a_30%,transparent)]">
    <CheckCircle width={20} height={20} strokeWidth={1.75} className="mt-0.5 shrink-0 text-[#079455]" />
    <span className="flex min-w-0 flex-col gap-1 text-body text-foreground"><span className="font-medium">{title}</span>{children ? <span className="text-caption text-muted-foreground">{children}</span> : null}</span>
  </div>;
}
/** A titled list of facts: what a change does. */
export function Facts({ title, items }: { title: string; items: readonly ReactNode[] }) {
  return <div className="flex flex-col gap-1">
    <span className="text-body font-medium text-foreground">{title}</span>
    <ul className="flex flex-col gap-0.5 pl-4 text-caption text-muted-foreground [text-wrap:pretty] [&>li]:list-disc">{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
  </div>;
}
/** One labelled text field, its label written like a `TextArea`'s and its edge always showing: `InputField` greys the one,
 * at a weight it sets itself, and draws the other (`label+div`) only under the pointer or with the focus. */
export function Field({ label, value, onChange, error, hint, onEnter, ...input }: { label: string; value: string; onChange(value: string): void; error?: string | null; hint?: ReactNode; onEnter?(): void } & Pick<ComponentProps<typeof InputField>, 'type' | 'placeholder' | 'autoComplete' | 'autoFocus' | 'inputMode'>) {
  return <div className="flex flex-col gap-1.5">
    <InputGroup className="w-full [&_label]:pl-0 [&_label_span]:[font-variation-settings:'wght'_500]! [&_label_span:not(.text-destructive)]:text-foreground [&_label+div]:shadow-[inset_0_0_0_1px_var(--border)]"><InputField index={0} label={label} value={value} onChange={onChange} error={error ?? undefined} {...input}
      onKeyDown={onEnter ? (event) => { if (event.key === 'Enter') { event.preventDefault(); onEnter(); } } : undefined} /></InputGroup>
    {hint ? <Hint>{hint}</Hint> : null}
  </div>;
}
/** A one-line field among a row's controls or over a list: `label` is for assistive tech, and its edge always shows. */
export function RowField({ label, value, onChange, error, className = 'w-60', ...input }: { label: string; value: string; onChange(value: string): void; error?: string | null; className?: string; type?: string; placeholder?: string; icon?: IconComponent }) {
  return <span className={`flex max-w-full flex-col gap-1 ${className}`}>
    <InputGroup className="w-full rounded-lg shadow-[inset_0_0_0_1px_var(--border)]"><InputField index={0} label={label} labelHidden autoComplete="off" aria-invalid={error ? true : undefined} value={value} onChange={onChange} {...input} /></InputGroup>
    {error ? <FlowError>{error}</FlowError> : null}
  </span>;
}
/** The name of what a change can't bring back, typed to confirm it. */
export function TypedName({ name, value, onChange }: { name: string; value: string; onChange(value: string): void }) {
  return <div className="flex flex-col gap-1.5">
    <p className="text-body text-foreground">Type <strong className="font-semibold">{name}</strong> to confirm.</p>
    <RowField className="w-full" label={`Type ${name} to confirm`} value={value} onChange={onChange} />
  </div>;
}

export interface Choice { id: string; title: string; detail: ReactNode; icon?: ComponentType<{ width?: number; height?: number; strokeWidth?: number; className?: string }>; disabled?: string | null }
/** One-of choice cards (a radio group). A disabled card says why. */
export function ChoiceCards({ label, choices, value, onChange }: { label: string; choices: readonly Choice[]; value: string; onChange(id: string): void }) {
  return <div role="radiogroup" aria-label={label} className="grid gap-2">
    {choices.map((choice) => {
      const selected = choice.id === value;
      const Icon = choice.icon;
      return <button key={choice.id} type="button" role="radio" aria-checked={selected} data-choice={choice.id} disabled={Boolean(choice.disabled)} title={choice.disabled ?? undefined}
        onClick={() => onChange(choice.id)}
        className={`flex min-w-0 items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${selected ? 'bg-[color-mix(in_oklab,#6B97FF_10%,transparent)] shadow-[inset_0_0_0_1.5px_#6B97FF]' : 'shadow-[inset_0_0_0_1px_var(--border)] hover:bg-hover'}`}>
        <span aria-hidden className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full ${selected ? 'bg-[#6B97FF]' : 'shadow-[inset_0_0_0_1.5px_var(--border)]'}`}>{selected ? <span className="size-1.5 rounded-full bg-white" /> : null}</span>
        {Icon ? <Icon width={18} height={18} strokeWidth={1.5} className="mt-0.5 shrink-0 text-muted-foreground" /> : null}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5"><span className="text-body font-medium text-foreground">{choice.title}</span>
          <span className="text-caption text-muted-foreground">{choice.disabled ?? choice.detail}</span></span>
      </button>;
    })}
  </div>;
}
/** Many-of chips; unpicked ones are struck through. */
export function ChipPicker({ label, options, picked, onChange }: { label: string; options: ReadonlyArray<{ id: string; label: string }>; picked: ReadonlySet<string>; onChange(next: ReadonlySet<string>): void }) {
  return <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
    {options.map((option) => {
      const on = picked.has(option.id);
      return <button key={option.id} type="button" aria-pressed={on}
        onClick={() => { const next = new Set(picked); if (on) next.delete(option.id); else next.add(option.id); onChange(next); }}
        className={`rounded-full px-2.5 py-1 text-caption transition-colors ${on ? 'bg-foreground text-background' : 'text-muted-foreground line-through shadow-[inset_0_0_0_1px_var(--border)] hover:bg-hover hover:text-foreground'}`}>{option.label}</button>;
    })}
  </div>;
}
/** A key/value summary of a change. */
export function Summary({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  return <dl data-flow-summary="" className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 rounded-xl px-3 py-2.5 text-body shadow-[inset_0_0_0_1px_var(--border)]">
    {rows.map(([key, value]) => <div key={key} className="contents"><dt className="text-caption text-muted-foreground">{key}</dt><dd className="min-w-0 break-words text-foreground">{value}</dd></div>)}
  </dl>;
}
