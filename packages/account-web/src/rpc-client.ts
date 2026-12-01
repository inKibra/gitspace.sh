import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { BOT_ACT_PARAM } from '@gitspace/protocol/teams';
import { createRoutedTransport, tagRpcProcedures } from '@gitspace/protocol/routed-transport';
import { createBrowserClient, fetchTransport } from 'result-rpc/client';
import { currentDevice, deviceRejected } from './device-session.js';
import { createDeviceSignedFetch } from './device.js';

export const homeRpcUrl = '/rpc';

const signedFetch = createDeviceSignedFetch(currentDevice, deviceRejected);

let updated = false;
const updateListeners = new Set<() => void>();
/** Set once any call sees a server contract that differs from this page's bundle; only a reload recovers. */
export const appUpdate = {
  subscribe(listener: () => void) { updateListeners.add(listener); return () => { updateListeners.delete(listener); }; },
  current: () => updated,
};

/** The account app sends every call through its tenant; machine effects name their cache explicitly. */
export const rpcClient = createBrowserClient({
  contract: gitspaceContract,
  transport: createRoutedTransport({ homeUrl: homeRpcUrl, fetch: signedFetch }),
  onEvent: event => {
    if (event.type !== 'skew' || updated) return;
    updated = true;
    for (const listener of updateListeners) listener();
  },
});

/** A client whose calls carry one passkey step-up (`x-gitspace-step-up`), for the one change the proof names. */
export function stepUpRpcClient(proof: string) {
  return createBrowserClient({ contract: gitspaceContract, transport: fetchTransport({ url: homeRpcUrl, fetch: tagRpcProcedures(signedFetch), headers: { [STEP_UP_HEADER]: proof } }) });
}

/** A client whose calls are for the bot `bot` ("Settings for", `?as=<bot>`): they run as the bot, and only its own
 * settings procedures (`BOT_MANAGED_PROCEDURES`) are answered. */
export function botRpcClient(bot: string): typeof rpcClient {
  return createBrowserClient({ contract: gitspaceContract, transport: createRoutedTransport({ homeUrl: `${homeRpcUrl}?${BOT_ACT_PARAM}=${encodeURIComponent(bot)}`, fetch: signedFetch }) });
}
