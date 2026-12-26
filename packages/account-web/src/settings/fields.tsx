// The fields Settings' dialogs fill in beyond a line of text (`Field`): one of a few, several lines, and a value that is
// typed and never read back.
import { Select, SelectContent, SelectItem, SelectTrigger, useShape } from '@gitspace/ui';
import type { ReactNode } from 'react';
import { Field, FlowError } from './team-kit.js';

export function PickOne<Id extends string>({ label, value, options, onPick }: { label: string; value: Id; options: readonly { id: Id; label: string }[]; onPick(id: NoInfer<Id>): void }) {
  return <div className="flex flex-col gap-1.5"><span className="text-body font-medium text-foreground">{label}</span>
    <Select value={value} onValueChange={(picked) => { const found = options.find(({ id }) => id === picked); if (found) onPick(found.id); }}><SelectTrigger aria-label={label} className="w-full" />
      <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

/** Several lines under their label. `mono`: names, code or Markdown, which the browser doesn't spell-check. */
export function TextArea({ label, value, rows = 2, mono = false, placeholder, hint, error, onChange }: { label: string; value: string; rows?: number; mono?: boolean; placeholder?: string; hint?: ReactNode; error?: string | null; onChange(value: string): void }) {
  const shape = useShape();
  return <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">{label}
    <textarea rows={rows} spellCheck={!mono} value={value} placeholder={placeholder} aria-invalid={error ? true : undefined} className={`${shape.input} w-full border border-border bg-surface-2 p-2 font-normal text-foreground placeholder:text-muted-foreground ${mono ? 'font-mono text-caption' : 'text-body'}`} onChange={(event) => onChange(event.currentTarget.value)} />
    {hint ? <span className="text-caption font-normal text-muted-foreground">{hint}</span> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </label>;
}

/** A value that is typed and never read back. */
export function SecretField({ label, value, hint, autoFocus, onChange }: { label: string; value: string; hint?: string; autoFocus?: boolean; onChange(value: string): void }) {
  return <Field label={label} type="password" autoComplete="new-password" autoFocus={autoFocus} value={value} onChange={onChange} hint={hint} />;
}
