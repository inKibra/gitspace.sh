import type { SignInProviderId } from '@gitspace/protocol/test-people';

/** The one organization everybody is in at the pretend Microsoft. */
export const MICROSOFT_TENANT = '7d0c2a5e-3b64-4f19-9a8e-52c1f6b0d3e7';
/** What an app is given as a provider's address, below where GitSpace serves that provider. */
export const ISSUER_PATHS: Readonly<Record<SignInProviderId, string>> = {
  google: '', microsoft: `/${MICROSOFT_TENANT}/v2.0`, okta: '/oauth2/default', apple: '', github: '', slack: '',
};
