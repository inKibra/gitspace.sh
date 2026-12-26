/** A sign-in to a provider that runs in the cloud: whose accounts it adds to (`profileId`, a profile's id or this
 * browser's name for a person's own), the provider by its name in the `providers.*` calls, and the account it signs in
 * again, if it names one. */
export interface RecoverableProviderLogin { profileId: string; providerId: string; flowId: string; accountId?: string }
const PREFIX = 'gitspace:provider-login:';

/** Only opaque identity is retained: the flow's, and the id of the account row it signs in again. OAuth URLs, codes,
 * tokens and PKCE never enter browser storage. */
export function saveProviderLogin(flow: RecoverableProviderLogin): void {
  localStorage.setItem(`${PREFIX}${flow.profileId}`, JSON.stringify(flow));
}

export function readProviderLogin(profileId: string): RecoverableProviderLogin | null {
  const raw = localStorage.getItem(`${PREFIX}${profileId}`);
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (value === null || typeof value !== 'object' || !('profileId' in value) || value.profileId !== profileId || !('providerId' in value) || typeof value.providerId !== 'string' || !value.providerId || !('flowId' in value) || typeof value.flowId !== 'string' || !value.flowId) throw new Error('Saved sign-in identity is invalid. Cancel it before starting another sign-in.');
  return { profileId, providerId: value.providerId, flowId: value.flowId, ...('accountId' in value && typeof value.accountId === 'string' && value.accountId ? { accountId: value.accountId } : {}) };
}

export function forgetProviderLogin(profileId: string): void {
  localStorage.removeItem(`${PREFIX}${profileId}`);
}
