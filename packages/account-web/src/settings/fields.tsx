// The fields the plugin and skill dialogs fill in beyond a line of text (`Field`): one of a few, several lines, and a
// value that is typed and never read back.
import { InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, useShape } from '@gitspace/ui';
import type { ReactNode } from 'react';
import { FlowError, Hint } from './team-kit.js';

export function PickOne<Id extends string>({ label, value, options, onPick }: { label: string; value: Id; options: readonly { id: Id; label: string }[]; onPick(id: NoInfer<Id>): void }) {
  return <div className="flex flex-col gap-1.5"><span className="text-body text-foreground">{label}</span>
    <Select value={value} onValueChange={(picked) => { const found = options.find(({ id }) => id === picked); if (found) onPick(found.id); }}><SelectTrigger aria-label={label} className="w-full" />
      <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

export function TextArea({ label, value, rows, placeholder, hint, error, onChange }: { label: string; value: string; rows: number; placeholder?: string; hint?: ReactNode; error?: string | null; onChange(value: string): void }) {
  const shape = useShape();
  return <label className="flex flex-col gap-1.5 text-body text-foreground">{label}
    <textarea rows={rows} spellCheck={false} value={value} placeholder={placeholder} aria-invalid={error ? true : undefined} className={`${shape.input} w-full border border-border bg-surface-2 p-2 font-mono text-caption text-foreground placeholder:text-muted-foreground`} onChange={(event) => onChange(event.currentTarget.value)} />
    {hint ? <Hint>{hint}</Hint> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </label>;
}

/** A value that is typed and never read back. */
export function SecretField({ label, value, hint, onChange }: { label: string; value: string; hint: string; onChange(value: string): void }) {
  return <div className="flex flex-col gap-1.5">
    <InputGroup className="w-full"><InputField index={0} label={label} type="password" autoComplete="off" value={value} onChange={onChange} /></InputGroup>
    <Hint>{hint}</Hint>
  </div>;
}
