// The Inspector's Data tab: the values a workspace keeps, one line each with what last changed, who changed it and when.
// Whoever drives puts back what a value was.
import { Button, ScrollArea } from '@gitspace/ui';
import { ReverseLeft } from '@untitledui/icons';
import { useState, type ReactElement, type ReactNode } from 'react';
import type { CodemodeJson } from '@gitspace/protocol/codemode-unit';
import { describeDataWriter, type WorkspaceDataValue, type WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import { useNow } from '../pane.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcErrorMessage } from '../rpc-error-message.js';

/** The longest a changed part is written out on a value's line. */
const PART_SHOWN = 40;
const DID = { changed: 'changed', same: 'the same', removed: 'taken away' } as const;

/** The parts that differ between two values, each by its path (`ovens.4.degrees`): what it was and what it is, or null
 * where it wasn't there or is gone. */
export function dataDifferences(before: CodemodeJson | undefined, after: CodemodeJson | undefined, path = ''): { path: string; before: string | null; after: string | null }[] {
  if (typeof before === 'object' && typeof after === 'object' && before !== null && after !== null && Array.isArray(before) === Array.isArray(after)) {
    const was = new Map<string, CodemodeJson>(Object.entries(before)), is = new Map<string, CodemodeJson>(Object.entries(after));
    return [...new Set([...was.keys(), ...is.keys()])].flatMap((key) => dataDifferences(was.get(key), is.get(key), path === '' ? key : `${path}.${key}`));
  }
  const text = [before, after].map((value) => value === undefined ? null : JSON.stringify(value));
  const [was = null, is = null] = text.map((part) => part !== null && part.length > PART_SHOWN ? `${part.slice(0, PART_SHOWN)}…` : part);
  return text[0] === text[1] ? [] : [{ path, before: was, after: is }];
}

/** What last changed in a value, in a few words. */
function lastChange({ before, value }: WorkspaceDataValue): ReactNode {
  const [first, ...more] = dataDifferences(before?.value, value);
  if (!first) return null;
  if (before === null) return <><span className="text-muted-foreground">new </span>{first.after}</>;
  return <>
    {first.path === '' ? null : <span className="text-muted-foreground">{first.path} </span>}
    {first.before === null ? 'added ' : first.after === null ? 'gone, was ' : `${first.before} → `}{first.after ?? first.before}
    {more.length === 0 ? null : <span className="text-muted-foreground"> and {more.length} more</span>}
  </>;
}

/** `onPutBack` puts back what a value was before it last changed, and throws why not; absent for who doesn't drive. */
export function DataSurface({ data, onPutBack }: { data: WorkspaceDataView; onPutBack?: ((name: string, revision: number) => Promise<void>) | undefined }): ReactElement {
  const now = useNow(30_000);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ name: string; why: string } | null>(null);
  const putBack = async (name: string, revision: number): Promise<void> => {
    if (!onPutBack) return;
    setBusy(true);
    setFailed(null);
    try { await onPutBack(name, revision); }
    catch (cause) { setFailed({ name, why: rpcErrorMessage(cause, `Put ${name} back`) }); }
    finally { setBusy(false); }
  };
  // The account's clock may be ahead of this one.
  const ago = (at: number): string => formatRelativeTime(new Date(Math.min(at, now - 1)), now);
  return <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
    <ul aria-label="Values" className="flex min-w-0 flex-col divide-y divide-border">
      {data.values.map((value) => {
        const { name, before } = value, shown = open === name;
        return <li key={name}>
          <button type="button" aria-expanded={shown} onClick={() => setOpen(shown ? null : name)} className="flex min-h-11 w-full min-w-0 items-center gap-3 px-4 text-left text-caption hover:bg-hover">
            <strong className="max-w-[35%] shrink-0 truncate font-mono font-medium text-foreground">{name}</strong>
            <span className="min-w-0 flex-1 truncate text-foreground">{lastChange(value)}</span>
            <span className="flex max-w-[45%] shrink-0 text-muted-foreground"><span className="truncate">{describeDataWriter(value.changedBy)}</span><span className="shrink-0 whitespace-pre"> · {ago(value.changedAt)}</span></span>
          </button>
          {shown ? <div className="flex min-w-0 flex-col gap-3 px-4 pb-4 text-caption">
            {value.writtenAt === value.changedAt ? null : <p className="text-muted-foreground">Written again {ago(value.writtenAt)} by {describeDataWriter(value.writtenBy)}, the same.</p>}
            <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-foreground">{JSON.stringify(value.value, null, 2)}</pre>
            {before === null ? null : <>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">Before, from {describeDataWriter(before.by)} · {ago(before.at)}</span>
                {onPutBack ? <Button variant="secondary" size="compact" type="button" disabled={busy} onClick={() => void putBack(name, value.revision)}><ReverseLeft width={13} height={13} strokeWidth={1.75} />Put back</Button> : null}
              </div>
              <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-muted-foreground">{JSON.stringify(before.value, null, 2)}</pre>
            </>}
            {failed?.name === name ? <p role="alert" className="text-destructive">{failed.why}</p> : null}
          </div> : null}
        </li>;
      })}
    </ul>
    <details className="border-t border-border px-4 py-3 text-caption text-muted-foreground">
      <summary className="cursor-pointer">Last writes</summary>
      <ul aria-label="Last writes" className="mt-2 flex flex-col gap-1.5">
        {data.writes.map(({ id, name, at, by, did }) => <li key={id} className="flex min-w-0 gap-3">
          <span className="min-w-0 flex-1 truncate"><span className="font-mono text-foreground">{name}</span> {DID[did]}</span>
          <span className="max-w-[60%] shrink-0 truncate">{describeDataWriter(by)} · {ago(at)}</span>
        </li>)}
      </ul>
    </details>
  </ScrollArea>;
}
