// Which sites agents may open in somebody's Chrome, as every screen here reads and words them: a project's list and the
// viewer's own (`@gitspace/protocol/browser-sites`).
import { sitePatternOf, type OwnSites, type ProjectSites } from '@gitspace/protocol/browser-sites';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { TestPeople } from '@gitspace/protocol/test-people';
import { BROWSER_SITE_LEVELS, BrowserOriginPatternSchema, type BrowserSiteLevel } from '@gitspace/protocol-environment';
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useLiveChanges } from './live-notices.js';
import { usePaneActive } from './pane.js';
import { rpcClient } from './rpc-client.js';
import { valueOf, type Answer } from './settings/page-parts.js';
import { refusalOf, RowField } from './settings/team-kit.js';

/** What each level lets agents do on a site in a Chrome. */
export const SITE_LEVEL_LABEL: Readonly<Record<BrowserSiteLevel, string>> = { read: 'Look only', interact: 'Click and type', full: 'Run scripts too' };

export function SiteLevelSelect({ host, value, disabled, onPick }: { host: string; value: BrowserSiteLevel; disabled?: boolean; onPick(level: BrowserSiteLevel): void }) {
  return <Select value={value} disabled={disabled} onValueChange={(next) => { const level = BROWSER_SITE_LEVELS.find((id) => id === next); if (level) onPick(level); }}>
    <SelectTrigger aria-label={`What agents may do on ${host}`} className="w-44" />
    <SelectContent>{BROWSER_SITE_LEVELS.map((level, index) => <SelectItem key={level} value={level} index={index}>{SITE_LEVEL_LABEL[level]}</SelectItem>)}</SelectContent>
  </Select>;
}

/** The field that puts another site on a list, `label` on its button. `listed`: the sites that are on it, for which it
 * says `known`. `onAdd` answers whether the site was added, which empties the field. */
export function AddSite({ label, placeholder, listed, known, disabled, onAdd }: { label: string; placeholder: string; listed: readonly { pattern: string }[]; known: string; disabled: boolean; onAdd(pattern: string): Promise<boolean> }) {
  const [typed, setTyped] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);
  const pattern = sitePatternOf(typed);
  const there = listed.some((site) => site.pattern === pattern);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!pattern || there || disabled) return;
    if (!BrowserOriginPatternSchema.safeParse(pattern).success) { setInvalid('Write a site as example.com or *.example.com'); return; }
    if (await onAdd(pattern)) setTyped('');
  };
  return <form className="flex flex-wrap items-start gap-2" onSubmit={(event) => void add(event)}>
    <RowField className="w-72" label="Site" placeholder={placeholder} value={typed} onChange={(next) => { setTyped(next); setInvalid(null); }} error={there ? known : invalid} />
    <Button type="submit" variant="secondary" disabled={disabled || !pattern || there}>{label}</Button>
  </form>;
}

const and = new Intl.ListFormat('en', { type: 'conjunction' });
export function namesText(names: readonly string[]): string {
  return and.format(names);
}
/** Who is asked to allow a site: “Mina is asked”. */
export function leadsAsked(leads: readonly string[]): string {
  return leads.length > 2 ? 'The Leads are asked' : leads.length === 2 ? `${namesText(leads)} are asked` : `${leads[0] ?? 'A Lead'} is asked`;
}

/** What adding `pattern` to a project's list did, for somebody who allows sites there or proposes them. */
export function siteAddedText({ mayAllow, leads }: ProjectSites, projectName: string, pattern: string): string {
  return mayAllow ? `${pattern} is allowed in ${projectName}.` : `You proposed ${pattern}. ${leadsAsked(leads)} to allow it.`;
}

/** A list of sites as last read. */
export interface SitesRead<T> {
  value: T | null;
  /** Why the last read failed; `value` is then from before. */
  error: string | null;
  refresh(): Promise<void>;
  /** Makes a change, whose answer is the list after it; throws its refusal. */
  change(call: () => Promise<Answer<T>>): Promise<void>;
}

/** Reads a list, and again on its notices and when the person comes back to the window. `key` null: nothing is read. */
function useSitesRead<T>(key: string | null, read: () => Promise<Answer<T>>, operation = 'Read the allowed sites'): SitesRead<T> {
  const [held, setHeld] = useState<{ key: string | null; value: T | null; error: string | null }>({ key, value: null, error: null });
  const latest = useRef(read);
  latest.current = read;
  // A read that began before a newer one, or before a change, is from before it.
  const round = useRef(0);
  const active = usePaneActive();
  const changes = useLiveChanges(key === null ? null : accountLiveKey('browsers'));
  const refresh = useCallback(async () => {
    if (key === null) return;
    const mine = ++round.current;
    try {
      const value = await valueOf(latest.current());
      if (mine === round.current) setHeld({ key, value, error: null });
    } catch (cause) {
      if (mine === round.current) setHeld((now) => ({ key, value: now.key === key ? now.value : null, error: refusalOf(cause, operation) }));
    }
  }, [key, operation]);
  const change = useCallback(async (call: () => Promise<Answer<T>>) => {
    const value = await valueOf(call());
    round.current += 1;
    setHeld({ key, value, error: null });
  }, [key]);
  useEffect(() => { void refresh(); }, [refresh, changes]);
  useEffect(() => {
    if (!active || key === null) return;
    const again = () => void refresh();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [active, key, refresh]);
  const current = held.key === key;
  return { value: current ? held.value : null, error: current ? held.error : null, refresh, change };
}

/** The sites a project allows, and those that wait for a Lead; `projectId` null reads nothing. */
export function useProjectSites(projectId: string | null): SitesRead<ProjectSites> {
  return useSitesRead(projectId, () => rpcClient.projects.sites.get({ projectId: projectId ?? '' }));
}
/** A project's test people and its pretend sign-ins. */
export function useTestPeople(projectId: string): SitesRead<TestPeople> {
  return useSitesRead(projectId, () => rpcClient.projects.testPeople.get({ projectId, workspaceId: null }), 'Read the test people');
}
/** The viewer's own list; `enabled` false reads nothing. */
export function useOwnSites(enabled = true): SitesRead<OwnSites> {
  return useSitesRead(enabled ? 'own' : null, () => rpcClient.settings.sites.get({}));
}
