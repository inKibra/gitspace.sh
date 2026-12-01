// The pieces the team Settings pages draw with: titled sections that say why they read only, outlined rows with their
// controls at the right, actions a viewer may not take (visible, dimmed, saying why), and the dialog frame their
// changes run in, with an optional step indicator, an error line and a success panel.
import {
  Badge, Button, Card, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  InputField, InputGroup, Tooltip,
} from '@gitspace/ui';
import { Check, CheckCircle } from '@untitledui/icons';
import type { ComponentProps, ReactNode } from 'react';
import { isTaggedError } from 'result-rpc';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { rpcErrorMessage } from '../rpc-error-message.js';

/** A refusal's own words: the server's message when it gave one, else what failed. */
export function refusalOf(error: unknown, operation: string): string {
  if (isTaggedError(error) && error.data !== null && typeof error.data === 'object' && 'message' in error.data && typeof error.data.message === 'string' && error.data.message.trim()) return error.data.message;
  return rpcErrorMessage(error, operation);
}

export function Section({ title, description, scope, readOnly, actions, children }: { title: ReactNode; description?: ReactNode; scope?: 'Team' | 'Project'; readOnly?: string | null; actions?: ReactNode; children: ReactNode }) {
  return <section className="flex flex-col gap-3" aria-label={typeof title === 'string' ? title : undefined}>
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="flex items-center gap-2 text-subtitle font-semibold text-foreground">{title}{scope ? <Badge size="compact" color={scope === 'Project' ? 'teal' : 'gray'}>{scope}</Badge> : null}
          {readOnly ? <Tooltip content={readOnly}><span data-read-only={readOnly}><Badge size="compact" color="amber">Read only</Badge></span></Tooltip> : null}</h2>
        {description ? <p className="max-w-3xl text-caption text-muted-foreground [text-wrap:pretty]">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
    {children}
  </section>;
}

export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return <CardGroup orientation="inline" border="outlined" separated proximityHover={false} aria-label={label}>{children}</CardGroup>;
}
/** A row: its text takes the room it needs and its controls sit at the right, wrapping under the text when narrow. */
export function Row({ title, description, extra, children, index }: { title: ReactNode; description?: ReactNode; extra?: ReactNode; children?: ReactNode; index?: number }) {
  return <Card size="compact" index={index} className="flex-wrap gap-y-0">
    <CardHeader className="min-w-0 basis-64 grow break-words [overflow-wrap:anywhere]"><CardTitle>{title}</CardTitle>{description ? <CardDescription>{description}</CardDescription> : null}{extra}</CardHeader>
    {children ? <CardFooter className="flex-wrap justify-end gap-2 py-1.5">{children}</CardFooter> : null}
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
      <DialogFooter className="flex-wrap">{footer}</DialogFooter>
    </DialogContent>
  </Dialog>;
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
/** One labelled text field. */
export function Field({ label, value, onChange, error, placeholder, hint, onEnter }: { label: string; value: string; onChange(value: string): void; error?: string | null; placeholder?: string; hint?: ReactNode; onEnter?(): void }) {
  return <div className="flex flex-col gap-1.5">
    <InputGroup className="w-full"><InputField index={0} label={label} value={value} onChange={onChange} error={error ?? undefined} placeholder={placeholder}
      onKeyDown={onEnter ? (event) => { if (event.key === 'Enter') { event.preventDefault(); onEnter(); } } : undefined} /></InputGroup>
    {hint ? <Hint>{hint}</Hint> : null}
  </div>;
}
