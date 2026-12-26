// The viewer's paired Chromes and each project's approvals of them, as the account relay keeps them, and what an address
// asks of Settings › Browsers.
import { useEffect, useRef, useState } from 'react';
import type { RuntimeAccountBrowserPairingCode, RuntimeAccountBrowserRelayStatus, RuntimeProjectBrowserPreferences, RuntimeProjectBrowserSettings } from '@gitspace/protocol-runtime';
import { Badge } from '@gitspace/ui';
import { accountBrowserStatus, confirmAccountBrowser, downloadAccountBrowserExtension, pairAccountBrowser, projectBrowserSettings, setDefaultAccountBrowser, unpairAccountBrowser, updateAccountBrowser, updateProjectBrowserSettings } from './browser-relay-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';

type Pairing = RuntimeAccountBrowserRelayStatus['pairings'][number];
type Project = { id: string; name: string };

/** Your paired Chromes and each project's approvals of them, with the account relay's actions. */
export interface BrowserPluginsState {
  relay: RuntimeAccountBrowserRelayStatus | null;
  /** Each project's Chrome settings, by project id. */
  settings: Readonly<Record<string, RuntimeProjectBrowserSettings>>;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
  /** Reads the pairings only, as the pairing dialog does while it waits for the extension. */
  pollStatus(): Promise<RuntimeAccountBrowserRelayStatus>;
  downloadExtension(): Promise<void>;
  /** Starts pairing a Chrome: the viewer's own, or (`team`, for an Owner or Admin) the team's. */
  pair(team: boolean): Promise<RuntimeAccountBrowserPairingCode>;
  confirm(pairingId: string, fingerprint: string): Promise<void>;
  /** Names a Chrome or sets its note for agents. */
  updateChrome(pairingId: string, change: { name?: string; note?: string }): Promise<void>;
  /** Makes one of the viewer's own Chromes their default, or with null none. */
  setDefault(pairingId: string | null): Promise<void>;
  forget(pairingId: string): Promise<void>;
  updateProject(projectId: string, expectedRevision: number, preferences: RuntimeProjectBrowserPreferences): Promise<void>;
}

/** What the pairing dialog was opened for: a new Chrome (with a project to approve it in), or resuming one pairing. */
export interface PairChromeRequest { projectId: string | null; pairingId?: string }

/** What the address asks of Browsers, read once and then dropped from it: `pair=<project>` opens the pairing dialog with
 * that project chosen, `resume=<pairingId>` (an extension that paired itself from its folder) that pairing's dialog where
 * its row opens it, and `manage=<pairingId>` (Approve… in a Chrome's popup) that Chrome's panel. */
export function useLinkedPairing() {
  const [linked] = useState(() => typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search));
  const [pairing, setPairing] = useState<PairChromeRequest | null>(() => linked.get('resume') ? { projectId: null, pairingId: linked.get('resume')! } : linked.has('pair') ? { projectId: linked.get('pair') || null } : null);
  useEffect(() => {
    if (!linked.has('pair') && !linked.has('manage') && !linked.has('resume')) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('pair');
    url.searchParams.delete('manage');
    url.searchParams.delete('resume');
    window.history.replaceState(window.history.state, '', url);
  }, [linked]);
  return { manage: linked.get('manage'), pairing, setPairing };
}

/** Loads the relay's pairings and every project's Chrome settings for Settings › Browsers. */
export function useBrowserPlugins(projects: readonly Project[]): BrowserPluginsState {
  const [relay, setRelay] = useState<RuntimeAccountBrowserRelayStatus | null>(null);
  const [settings, setSettings] = useState<Readonly<Record<string, RuntimeProjectBrowserSettings>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const projectIds = projects.map(project => project.id);
  const projectKey = projectIds.join('|');
  const loadSettings = async () => {
    const values = await Promise.all(projectIds.map(projectId => projectBrowserSettings(projectId)));
    const next: Record<string, RuntimeProjectBrowserSettings> = {};
    for (const value of values) next[value.projectId] = value;
    return next;
  };
  const refresh = async () => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const [status, next] = await Promise.all([accountBrowserStatus(), loadSettings()]);
      if (current !== generation.current) return;
      setRelay(status); setSettings(next); setError(null);
    } catch (cause) { if (current === generation.current) setError(rpcErrorMessage(cause, 'Read your Chromes')); }
    finally { if (current === generation.current) setLoading(false); }
  };
  useEffect(() => { void refresh(); }, [projectKey]);
  const pollStatus = async () => { const value = await accountBrowserStatus(); setRelay(value); return value; };
  return {
    relay, settings, loading, error, refresh, pollStatus,
    downloadExtension: downloadAccountBrowserExtension,
    pair: async team => { const value = await pairAccountBrowser(team); await pollStatus(); return value; },
    // A confirmed Chrome joins every project's list, unapproved.
    confirm: async (pairingId, fingerprint) => { setRelay(await confirmAccountBrowser(pairingId, fingerprint)); setSettings(await loadSettings()); },
    updateChrome: async (pairingId, change) => { setRelay(await updateAccountBrowser(pairingId, change)); },
    setDefault: async (pairingId) => { setRelay(await setDefaultAccountBrowser(pairingId)); },
    forget: async (pairingId) => { setRelay(await unpairAccountBrowser(pairingId)); setSettings(await loadSettings()); },
    updateProject: async (projectId, expectedRevision, preferences) => {
      const value = await updateProjectBrowserSettings(projectId, expectedRevision, preferences);
      setSettings(current => ({ ...current, [projectId]: value }));
    },
  };
}

/** A Chrome's badge, as Settings › Machines badges machines: the team's, the viewer's, or another person's. */
export function ChromeOwnerBadge({ pairing }: { pairing: Pick<Pairing, 'owner' | 'yours'> }) {
  return <Badge color={pairing.owner === null ? 'gray' : 'blue'}>{pairing.owner === null ? 'Team' : pairing.yours ? 'Yours' : `${pairing.owner.name}’s`}</Badge>;
}
