import { Badge, Button, Card, CardContent } from '@gitspace/ui';
import { createRelayAuthorization, createServerClock, encodeDeviceInviteToken, sendSigned, signDeviceInvite } from '@gitspace/protocol';
import { credentialProtocolBase64 } from '@gitspace/protocol/credential-vault';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ArrowRight } from '@untitledui/icons';
import { useEffect, useRef, useState } from 'react';
import { installDomains } from './install-domains.js';

/** Root proofs carry a timestamp the platform checks against its own clock. */
const platformClock = createServerClock();

/**
 * Account creation and recovery on the platform site: an invitation and a permanent handle, or a saved recovery key;
 * root-signed requests to this site and then to the account; and a link that connects this browser to the account.
 */
export function AccountStart() {
  const [handle, setHandle] = useState('');
  const [invite, setInvite] = useState(() => new URL(window.location.href).searchParams.get('invite') ?? '');
  const [usingSavedKey, setUsingSavedKey] = useState(false);
  const [savedRecoveryKey, setSavedRecoveryKey] = useState('');
  const [recoveryConfirmation, setRecoveryConfirmation] = useState('');
  const [identity, setIdentity] = useState<{ handle: string; recoveryKey: string } | null>(null);
  const rootKeyRef = useRef<Uint8Array | null>(null);
  const creatingRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ enrollmentUrl: string | null; expiresAt: number; handle: string } | null>(null);
  useEffect(() => {
    const clearRootKey = (): void => {
      rootKeyRef.current?.fill(0);
      rootKeyRef.current = null;
    };
    const clearPage = (): void => {
      clearRootKey();
      setIdentity(null);
      setSavedRecoveryKey('');
      setRecoveryConfirmation('');
      setCreated(null);
    };
    window.addEventListener('pagehide', clearPage);
    return () => {
      clearRootKey();
      window.removeEventListener('pagehide', clearPage);
    };
  }, []);
  useEffect(() => {
    if (!created?.enrollmentUrl) return;
    const timeout = window.setTimeout(() => setCreated((current) => current ? { ...current, enrollmentUrl: null } : null), Math.max(0, created.expiresAt - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [created]);
  const prepareAccount = (): void => {
    if (identity || creatingRef.current) return;
    const normalized = handle.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u.test(normalized)) {
      setError('Use 1 to 30 lowercase letters, numbers, or hyphens.');
      return;
    }
    setError(null);
    try {
      const savedKey = savedRecoveryKey.trim();
      if (usingSavedKey && !/^gsr_[A-Za-z0-9_-]{43}$/u.test(savedKey)) {
        throw new Error('Enter the complete recovery key beginning with gsr_.');
      }
      const rootPrivateKey = usingSavedKey
        ? credentialProtocolBase64.decode(`${savedKey.slice(4).replaceAll('-', '+').replaceAll('_', '/')}=`)
        : ed25519.utils.randomSecretKey();
      const recoveryKey = `gsr_${credentialProtocolBase64.encode(rootPrivateKey).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')}`;
      if (usingSavedKey && recoveryKey !== savedKey) {
        rootPrivateKey.fill(0);
        throw new Error('Recovery key is invalid.');
      }
      rootKeyRef.current = rootPrivateKey;
      setHandle(normalized);
      setIdentity({ handle: normalized, recoveryKey });
      setRecoveryConfirmation(usingSavedKey ? recoveryKey : '');
      setSavedRecoveryKey('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not prepare recovery key');
    }
  };
  const createAccount = async (): Promise<void> => {
    const rootPrivateKey = rootKeyRef.current;
    if (creatingRef.current || !identity || !rootPrivateKey || recoveryConfirmation.trim() !== identity.recoveryKey) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    const invitation = invite.trim();
    try {
      const { handle: accountHandle } = identity;
      const rootPublicKey = credentialProtocolBase64.encode(ed25519.getPublicKey(rootPrivateKey));
      const requestAccount = async (path: string, payload: Record<string, string>, baseUrl = window.location.origin) => {
        if (rootKeyRef.current !== rootPrivateKey) throw new Error('Resume with your saved recovery key to open this account.');
        const response = await sendSigned(platformClock, timestamp => fetch(new URL(path, baseUrl), {
          method: 'POST',
          cache: 'no-store',
          headers: {
            authorization: createRelayAuthorization(rootPrivateKey, path, timestamp),
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
        }));
        const body = await response.json() as { status: 'ok'; value: { userId: string; accountUrl: string; apiUrl: string } } | { status: 'error'; error: { code: string; message: string } };
        return { response, body };
      };
      let result = await requestAccount('/v1/accounts/recover', { handle: accountHandle, rootPublicKey });
      if (result.body.status === 'error' && (
        (result.response.status === 401 && result.body.error.code === 'VAULT_UNCONFIGURED')
        || (result.response.status === 404 && result.body.error.code === 'ACCOUNT_NOT_FOUND')
        || (result.response.status === 409 && result.body.error.code === 'ACCOUNT_INCOMPLETE')
      )) {
        if (!invitation) throw new Error('Enter your invitation to finish creating this account.');
        result = await requestAccount('/v1/accounts/bootstrap', { handle: accountHandle, invite: invitation, rootPublicKey });
      }
      if (!result.response.ok || result.body.status === 'error') throw new Error(result.body.status === 'error' ? result.body.error.message : `Account allocation failed with HTTP ${result.response.status}`);
      // Allocation is trusted platform work; application keys/state initialize
      // only at the tenant origin. Repeating this step after recovery is safe
      // when a previous allocation succeeded but tenant initialization did not.
      const vaultKey = sha256.create().update(new TextEncoder().encode('gitspace-vault-v1\n')).update(rootPrivateKey).digest();
      try {
        result = await requestAccount('/v1/accounts/bootstrap', { handle: accountHandle, rootPublicKey, vaultKey: credentialProtocolBase64.encode(vaultKey) }, result.body.value.apiUrl);
      } finally { vaultKey.fill(0); }
      const { response, body } = result;
      if (!response.ok || body.status === 'error') throw new Error(body.status === 'error' ? body.error.message : `Account request failed with HTTP ${response.status}`);
      if (rootKeyRef.current !== rootPrivateKey) throw new Error('Resume with your saved recovery key to open this account.');
      const now = Date.now();
      const expiresAt = now + 5 * 60_000;
      const browserInvite = signDeviceInvite({
        version: 1,
        userId: body.value.userId,
        inviteId: crypto.randomUUID(),
        kind: 'browser',
        label: 'GitSpace browser',
        scope: { kind: 'user' },
        capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'fleet.control', 'devices.manage', 'deployment.control'],
        canDelegate: true,
        issuedAt: now,
        expiresAt,
        grantTtlMs: null,
        enrollUrl: body.value.apiUrl,
      }, rootPrivateKey);
      const accountUrl = new URL(body.value.accountUrl);
      accountUrl.hash = new URLSearchParams({ enroll: encodeDeviceInviteToken(browserInvite) }).toString();
      rootPrivateKey.fill(0);
      rootKeyRef.current = null;
      setIdentity(null);
      setSavedRecoveryKey('');
      setRecoveryConfirmation('');
      setInvite('');
      setCreated({ enrollmentUrl: accountUrl.toString(), expiresAt, handle: accountHandle });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Account creation failed');
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };
  return <section id="start" className="mx-auto w-full max-w-4xl px-6 py-20 lg:py-28">
      <div className="mx-auto max-w-2xl text-center">
        <Badge color="gray">Invite only</Badge>
        <h2 className="mt-5 text-balance text-display font-semibold tracking-tight">Create your GitSpace account.</h2>
        <p className="mt-4 text-pretty text-body text-muted-foreground">Enter your invitation and choose your permanent handle, or recover an account with your saved key. Open GitSpace in this browser, then create a cloud machine or connect a computer when you need one. No installation is required to create your account.</p>
      </div>
      {created
        ? <Card className="mx-auto mt-10 max-w-2xl bg-surface-2 shadow-surface-3"><CardContent className="p-6 lg:p-8">
          <Badge color="green">Account ready</Badge>
          <h3 className="mt-5 text-title font-semibold">{created.handle}.{installDomains().account}</h3>
          <p className="mt-2 text-pretty text-body text-muted-foreground">Keep your saved recovery key safe. GitSpace cannot restore it for you. The private root key has been cleared from this page.</p>
          <p className="mt-4 text-pretty text-body text-muted-foreground">{created.enrollmentUrl ? 'Open GitSpace within five minutes to connect this browser. You can set up your account and create a cloud machine without installing the client.' : 'The browser connection link has expired. Use your saved recovery key to get a new one.'}</p>
          <div className="mt-6 flex flex-wrap gap-3">
            {created.enrollmentUrl ? <a href={created.enrollmentUrl} referrerPolicy="no-referrer"><Button variant="primary">Open GitSpace <ArrowRight width={16} height={16} /></Button></a> : <Button variant="primary" onClick={() => { setCreated(null); setUsingSavedKey(true); }}>Use saved recovery key</Button>}
          </div>
        </CardContent></Card>
        : <form className="mx-auto mt-10 max-w-xl space-y-4" onSubmit={(event) => { event.preventDefault(); if (identity) void createAccount(); else prepareAccount(); }}>
          <label className="block">
            <span className="mb-2 block text-caption font-medium">Invitation{usingSavedKey ? ' (only needed to finish signup)' : ''}</span>
            <input value={invite} disabled={creating} onChange={(event) => setInvite(event.target.value.trim())} className="min-h-12 w-full rounded-lg bg-surface-2 px-4 font-mono text-caption outline-none shadow-surface-2 focus:ring-2 focus:ring-[color:var(--focus-ring)]" placeholder="gsi_…" autoComplete="off" spellCheck={false} />
          </label>
          <label className="flex min-h-12 items-center rounded-lg bg-surface-2 px-4 shadow-surface-2 focus-within:ring-2 focus-within:ring-[color:var(--focus-ring)]">
            <span className="sr-only">Account handle</span>
            <input value={handle} disabled={identity !== null || creating} onChange={(event) => setHandle(event.target.value.toLowerCase().replace(/[^a-z0-9-]/gu, ''))} maxLength={30} className="min-w-0 flex-1 bg-transparent text-body outline-none" placeholder="your-handle" autoComplete="username" />
            <span className="text-caption text-muted-foreground">.{installDomains().account}</span>
          </label>
          {identity ? <>
            <div className="space-y-4 rounded-lg bg-surface-2 p-4 shadow-surface-2">
              <h3 className="text-body font-semibold">{usingSavedKey ? 'Saved recovery key loaded' : 'Save your recovery key first'}</h3>
              <p className="text-pretty text-caption text-muted-foreground">Save this key in a password manager with your handle and invitation. Anyone with the key can control your account. It stays in this page until your browser connection link is ready, never in browser storage. If signup is interrupted, resume with the same key.</p>
              {!usingSavedKey ? <>
                <label className="block">
                  <span className="mb-2 block text-caption font-medium">Recovery key</span>
                  <input readOnly value={identity.recoveryKey} onFocus={(event) => event.target.select()} className="min-h-12 w-full rounded-lg bg-surface-3 px-4 font-mono text-caption outline-none focus:ring-2 focus:ring-[color:var(--focus-ring)]" autoComplete="off" spellCheck={false} />
                </label>
                <label className="block">
                  <span className="mb-2 block text-caption font-medium">Paste your saved recovery key to confirm</span>
                  <input type="password" value={recoveryConfirmation} disabled={creating} onChange={(event) => setRecoveryConfirmation(event.target.value)} className="min-h-12 w-full rounded-lg bg-surface-3 px-4 font-mono text-caption outline-none focus:ring-2 focus:ring-[color:var(--focus-ring)]" autoComplete="off" autoCapitalize="none" spellCheck={false} />
                </label>
              </> : null}
              <p className="text-pretty text-caption text-muted-foreground">Preparing or importing a key does not create an account. Continue below when your key is saved. Every retry uses this same key and handle.</p>
            </div>
            <Button variant="primary" type="submit" disabled={creating || recoveryConfirmation.trim() !== identity.recoveryKey || (!usingSavedKey && !invite)} className="w-full">{creating ? 'Checking account…' : usingSavedKey ? 'Recover or finish signup' : 'Create invited account'}</Button>
          </> : <>
            <label className="flex min-h-12 items-center gap-3 text-caption">
              <input type="checkbox" checked={usingSavedKey} onChange={(event) => { setUsingSavedKey(event.target.checked); setSavedRecoveryKey(''); setError(null); }} />
              Resume with a saved recovery key
            </label>
            {usingSavedKey ? <label className="block">
              <span className="mb-2 block text-caption font-medium">Saved recovery key</span>
              <input type="password" value={savedRecoveryKey} onChange={(event) => setSavedRecoveryKey(event.target.value)} className="min-h-12 w-full rounded-lg bg-surface-2 px-4 font-mono text-caption outline-none shadow-surface-2 focus:ring-2 focus:ring-[color:var(--focus-ring)]" placeholder="gsr_…" autoComplete="off" autoCapitalize="none" spellCheck={false} />
            </label> : null}
            <Button variant="primary" type="submit" disabled={!handle || (usingSavedKey ? !savedRecoveryKey.trim() : !invite)} className="w-full">{usingSavedKey ? 'Use saved recovery key' : 'Prepare recovery key'}</Button>
          </>}
        </form>}
      {error ? <p role="alert" className="mx-auto mt-4 max-w-xl text-body text-red-600">{error}</p> : null}
  </section>;
}
