import { env } from 'cloudflare:workers';
import type { RuntimeBrowserTrust } from '@gitspace/protocol-runtime';
import type { AccountBrowserRelay, BrowserRelayAnswer } from '../../src/browser-relay.js';
import type { BrowserTeam, BrowserUse, BrowserViewer } from '../../src/browser-owners.js';
import type { UserRelayDO } from '../../src/index.js';

/** The account's first Owner, as these tests act: pairing their own Chrome and using it in their own turns. */
export const OWNER_VIEWER: BrowserViewer = { principalId: env.ACCOUNT_ID, accountRole: 'owner' };
export const OWNER_USE: BrowserUse = { actor: env.ACCOUNT_ID, holders: [] };
/** A team with no people, told nothing, recording no unpair. */
export const TEST_TEAM: BrowserTeam = { people: async () => [], chromesUnpaired: async () => {}, chromeUnpaired: async () => {}, chromeWaits: async () => {} };

/** The value of a relay answer; a refusal throws its message. */
export async function answered<T>(answer: Promise<BrowserRelayAnswer<T>>): Promise<T> {
  const result = await answer;
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

type Driven = Pick<AccountBrowserRelay, 'fetch' | 'pair' | 'redeemPairingCode' | 'status' | 'confirm' | 'setChrome' | 'placement' | 'unpair' | 'execute' | 'secureFill' | 'scriptBegin' | 'projectSettings' | 'setProjectSettings' | 'retireWorkspace' | 'powers' | 'everything'>;

/** A browser relay as tests drive it, every call as the Owner (`OWNER_VIEWER`, `OWNER_USE`; a project manager), a
 * refused answer throwing its message. `pair` starts a pairing for the Owner (with `owner` null, a team Chrome) and
 * redeems its short code, as GitSpace and then the extension do, answering the pairing's details; `start` and `redeem`
 * are those two steps apart. */
export class HostedBrowserRelay {
  constructor(private readonly relay: Driven) {}
  fetch = (request: Request) => this.relay.fetch(request);
  pair = async (trust: RuntimeBrowserTrust, endpoint: string, owner: string | null = OWNER_VIEWER.principalId) => {
    const redeemed = await this.relay.redeemPairingCode((await this.relay.pair(trust, owner)).code, '198.51.100.1', endpoint);
    if (!redeemed.ok) throw new Error(redeemed.message);
    return redeemed.value;
  };
  start = (trust: RuntimeBrowserTrust, machineId?: string) => this.relay.pair(trust, OWNER_VIEWER.principalId, machineId);
  redeem: Driven['redeemPairingCode'] = (code, ip, endpoint) => this.relay.redeemPairingCode(code, ip, endpoint);
  status = () => this.relay.status(OWNER_VIEWER);
  confirm = (pairingId: string, fingerprint: string) => answered(this.relay.confirm(OWNER_VIEWER, pairingId, fingerprint));
  setChrome = (pairingId: string, change: { name?: string; note?: string }) => answered(this.relay.setChrome(OWNER_VIEWER, pairingId, change));
  placement = (projectId: string, pairingId?: string) => this.relay.placement(projectId, pairingId, OWNER_USE);
  unpair = (pairingId: string) => answered(this.relay.unpair(OWNER_VIEWER, pairingId));
  execute: Driven['execute'] = authorization => this.relay.execute(authorization);
  scriptBegin: Driven['scriptBegin'] = authorization => this.relay.scriptBegin(authorization);
  secureFill: Driven['secureFill'] = (authorization, value) => this.relay.secureFill(authorization, value);
  projectSettings = (projectId: string) => this.relay.projectSettings(projectId, OWNER_USE);
  setProjectSettings = (projectId: string, expectedRevision: number, preferences: Parameters<Driven['setProjectSettings']>[2]) => answered(this.relay.setProjectSettings(projectId, expectedRevision, preferences, OWNER_VIEWER, true));
  retireWorkspace: Driven['retireWorkspace'] = (projectId, workspaceId) => this.relay.retireWorkspace(projectId, workspaceId);
  powers: Driven['powers'] = (projectId, workspaceId) => this.relay.powers(projectId, workspaceId);
  everything: Driven['everything'] = (projectId, workspaceId, pairingId, on) => this.relay.everything(projectId, workspaceId, pairingId, on);
}

/** A browser relay as tests drive it: a relay object's (`hostedBrowserRelay`) or one constructed over the same storage,
 * as a relay woken from hibernation would be. */
export function drivenBrowserRelay(relay: Driven): HostedBrowserRelay {
  return new HostedBrowserRelay(relay);
}

/** The browser relay of a live relay object. Extension sockets are hibernatable, so their frames reach the relay object
 * that accepted them, never a separately constructed `AccountBrowserRelay`. */
export function hostedBrowserRelay(relay: UserRelayDO): HostedBrowserRelay {
  return drivenBrowserRelay({
    fetch: request => relay.fetch(request),
    pair: (trust, owner, machineId) => relay.browserRelayPair(trust, owner, machineId),
    redeemPairingCode: (code, ip, endpoint) => relay.browserRelayRedeemPairingCode(code, ip, endpoint),
    status: viewer => relay.browserRelayStatus(viewer),
    confirm: (viewer, pairingId, fingerprint) => relay.browserRelayConfirm(viewer, pairingId, fingerprint),
    setChrome: (viewer, pairingId, change) => relay.browserRelaySetChrome(viewer, pairingId, change),
    placement: (projectId, pairingId, use) => relay.browserRelayPlacement(projectId, pairingId, use),
    unpair: (viewer, pairingId) => relay.browserRelayUnpair(viewer, pairingId),
    execute: authorization => relay.browserRelayExecute(authorization),
    secureFill: (authorization, value) => relay.browserRelaySecureFill(authorization, value),
    scriptBegin: authorization => relay.browserRelayScriptBegin(authorization),
    projectSettings: (projectId, use) => relay.browserRelayProjectSettings(projectId, use),
    setProjectSettings: (projectId, expectedRevision, preferences, viewer, projectManager) => relay.browserRelaySetProjectSettings(projectId, expectedRevision, preferences, viewer, projectManager),
    retireWorkspace: (projectId, workspaceId) => relay.browserRelayRetireWorkspace(projectId, workspaceId),
    powers: (projectId, workspaceId) => relay.browserRelayPowers(projectId, workspaceId),
    everything: (projectId, workspaceId, pairingId, on) => relay.browserRelayEverything(projectId, workspaceId, pairingId, on),
  });
}
