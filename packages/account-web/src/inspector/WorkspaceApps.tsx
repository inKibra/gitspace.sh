// The workspace's apps, in the Inspector's first tab: the pages of the drive's folder `apps`, one shown at a time.
import { Button, TabsSubtle, TabsSubtleItem } from '@gitspace/ui';
import { AlertCircle, Check } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { AppSurface, type AppSurfaceProps } from './AppSurface.js';
import { ic, Padded, type InspectorArtifactContent } from './inspector-shared.js';

/** An app's page in the drive, at the version the drive lists. */
export interface AppFile { readonly name: string; readonly url: string; readonly hash: string }

const APP_PATH = /^apps\/([^/]+)\.html$/u;
/** The name of the app a drive file is, or null for any other file. */
export const appName = (path: string): string | null => APP_PATH.exec(path)?.[1] ?? null;
/** An app's name as people read it: `oven-fleet` is Oven fleet. */
export function appLabel(name: string): string {
  const words = name.replace(/[-_]+/gu, ' ').trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export interface WorkspaceAppsProps extends Omit<AppSurfaceProps, 'name' | 'html' | 'version' | 'beside'> {
  readonly files: readonly AppFile[];
  /** The app the workspace opens with, by name. */
  readonly opensWith: string | null;
  /** The app somebody asked for from outside the Inspector, by name. */
  readonly asked?: string | null;
  /** Chooses it, null for none; absent for who doesn't drive. */
  onOpenWith?: ((name: string | null) => Promise<void>) | undefined;
  onRead(file: AppFile, signal: AbortSignal): Promise<InspectorArtifactContent>;
}

export function WorkspaceApps({ files, opensWith, asked = null, onOpenWith, onRead, ...app }: WorkspaceAppsProps): ReactElement | null {
  const [chosen, setChosen] = useState<string | null>(asked);
  useEffect(() => { if (asked !== null) setChosen(asked); }, [asked]);
  const file = files.find(({ name }) => name === (chosen ?? opensWith)) ?? files[0];
  const [page, setPage] = useState<{ name: string; hash: string; html: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const read = useRef(onRead);
  read.current = onRead;
  // A new version of the page takes the place of the one shown once it is read.
  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    setFailed(null);
    void read.current(file, controller.signal).then((content) => {
      content.dispose?.();
      if (controller.signal.aborted) return;
      if (content.source === null) throw new Error('Its page is too large to show');
      setPage({ name: file.name, hash: file.hash, html: content.source });
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setFailed(rpcErrorMessage(cause, `Open ${file.name}`)); });
    return () => controller.abort();
  }, [file?.url, file?.hash, tries]);
  if (!file) return null;
  const html = page?.name === file.name ? page.html : null;
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    {files.length > 1 ? <TabsSubtle idPrefix="workspace-apps" size="compact" className="shrink-0 overflow-x-auto px-2 py-1" selectedIndex={files.indexOf(file)} onSelect={(index) => setChosen(files[index]?.name ?? null)} aria-label="Apps">
      {files.map(({ name }, index) => <TabsSubtleItem index={index} label={appLabel(name)} key={name} />)}
    </TabsSubtle> : null}
    {failed !== null && html === null
      ? <Padded><EmptyState icon={ic(AlertCircle, 22)} title={`${appLabel(file.name)} could not open`} description={failed} action={<Button variant="secondary" size="compact" type="button" onClick={() => setTries((count) => count + 1)}>Try again</Button>} /></Padded>
      : <AppSurface key={file.name} name={file.name} html={html} version={html === null ? null : page?.hash ?? null} {...app} beside={onOpenWith ? <Button variant="ghost" size="compact" type="button" aria-pressed={opensWith === file.name} title="For everybody who opens this workspace" onClick={() => void onOpenWith(opensWith === file.name ? null : file.name)}>
        {opensWith === file.name ? <><Check width={13} height={13} strokeWidth={1.75} />Opens with this</> : 'Open with this'}
      </Button> : null} />}
  </div>;
}
