import { z } from 'zod';
import { RuntimeAccountBrowserPairingCodeSchema, RuntimeAccountBrowserRelayStatusSchema, RuntimeProjectBrowserSettingsSchema, type RuntimeProjectBrowserPreferences } from '@gitspace/protocol-runtime';
import { appUpdate } from './app-update.js';
import { createDeviceSignedFetch } from './device.js';
import { currentDevice, deviceRejected } from './device-session.js';

const signedFetch = createDeviceSignedFetch(currentDevice, deviceRejected);
async function request(...[action, body]:
  | [action: 'status' | 'extension.zip']
  | [action: 'pair', body: { team: boolean }]
  | [action: 'unpair', body: { pairingId: string }]
  | [action: 'confirm', body: { pairingId: string; fingerprint: string }]
  | [action: 'chrome', body: { pairingId: string; name?: string; note?: string }]
  | [action: 'default', body: { pairingId: string | null }]
  | [action: 'project-status', body: { projectId: string }]
  | [action: 'project-update', body: { projectId: string; expectedRevision: number; preferences: RuntimeProjectBrowserPreferences }]
) {
  const device = await currentDevice();
  if (!device) throw new Error('Reconnect this browser first');
  const response = await signedFetch(new URL(`/api/browser-relay/${action}`, window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: device.userId, ...body }) });
  if (!response.ok) {
    // The account explains a refusal ("Default Chrome must be approved…"); the status alone says nothing.
    const reason = z.object({ error: z.object({ message: z.string() }) }).safeParse(await response.json().catch(() => null));
    throw new Error(reason.success ? reason.data.error.message : `Chrome ${action} failed (${response.status})`);
  }
  return response;
}
/** The relay's answer as this page's bundle reads it. The relay's schemas take no key they don't name, so an answer
 * the bundle cannot read comes from a release newer than the page: the reload notice shows (`appUpdate`), and the
 * call fails saying so instead of with the parser's words. */
async function answered<T extends z.ZodType>(value: T, response: Response): Promise<z.infer<T>> {
  const body = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(await response.json());
  const result = body.success ? value.safeParse(body.data.value) : body;
  if (result.success) return result.data;
  appUpdate.unreadable();
  throw new Error('GitSpace was updated since this page loaded. Reload to see your Chromes.');
}
export async function accountBrowserStatus() {
  return answered(RuntimeAccountBrowserRelayStatusSchema, await request('status'));
}
/** Starts pairing a Chrome, yours or (for an Owner or Admin) the team's: its short code to type into the extension's
 * popup. */
export async function pairAccountBrowser(team: boolean) {
  return answered(RuntimeAccountBrowserPairingCodeSchema, await request('pair', { team }));
}
export async function unpairAccountBrowser(pairingId: string) {
  return answered(RuntimeAccountBrowserRelayStatusSchema, await request('unpair', { pairingId }));
}
export async function confirmAccountBrowser(pairingId: string, fingerprint: string) {
  return answered(RuntimeAccountBrowserRelayStatusSchema, await request('confirm', { pairingId, fingerprint }));
}
/** Names a paired Chrome or sets its note for agents; both are the Chrome's, shown in every project. */
export async function updateAccountBrowser(pairingId: string, change: { name?: string; note?: string }) {
  return answered(RuntimeAccountBrowserRelayStatusSchema, await request('chrome', { pairingId, ...change }));
}
/** Makes one of your own Chromes your default, the one your turns use when a request names none; null: none is. */
export async function setDefaultAccountBrowser(pairingId: string | null) {
  return answered(RuntimeAccountBrowserRelayStatusSchema, await request('default', { pairingId }));
}
export async function projectBrowserSettings(projectId: string) {
  return answered(RuntimeProjectBrowserSettingsSchema, await request('project-status', { projectId }));
}
export async function updateProjectBrowserSettings(projectId: string, expectedRevision: number, preferences: RuntimeProjectBrowserPreferences) {
  return answered(RuntimeProjectBrowserSettingsSchema, await request('project-update', { projectId, expectedRevision, preferences }));
}
export async function downloadAccountBrowserExtension() {
  const response = await request('extension.zip');
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'gitspace-browser-extension.zip';
  try { document.body.append(anchor); anchor.click(); } finally { anchor.remove(); URL.revokeObjectURL(url); }
}
