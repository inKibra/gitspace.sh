// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { readProviderLogin, saveProviderLogin } from './provider-login-recovery.js';

describe('provider sign-in recovery', () => {
  afterEach(() => localStorage.clear());

  it('keeps the account row a Sign in again named, and reads a sign-in saved without one', () => {
    saveProviderLogin({ profileId: 'default', providerId: 'anthropic', flowId: 'flow-1', accountId: '12' });
    expect(readProviderLogin('default')).toEqual({ profileId: 'default', providerId: 'anthropic', flowId: 'flow-1', accountId: '12' });
    // As a browser saved it before a sign-in could name a row.
    localStorage.setItem('gitspace:provider-login:default', JSON.stringify({ profileId: 'default', providerId: 'anthropic', flowId: 'flow-2' }));
    expect(readProviderLogin('default')).toEqual({ profileId: 'default', providerId: 'anthropic', flowId: 'flow-2' });
  });
});
