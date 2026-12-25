import { Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, ThinkingIndicator } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { z } from 'zod';

const InfoSchema = z.object({
  hostname: z.string(),
  repositories: z.array(z.string()),
  expiresAt: z.string().nullable(),
  access: z.enum(['sign-in', 'no-access', 'allowed']),
  login: z.string().nullable(),
});
type Info = z.infer<typeof InfoSchema>;

type Loaded =
  | { kind: 'loading' }
  | { kind: 'ready'; info: Info }
  | { kind: 'error'; message: string };

/** Public sign-in gate for a workspace service shared with GitHub repository readers. */
export function ServiceSharePage() {
  const query = new URLSearchParams(window.location.search);
  const hostname = query.get('hostname') ?? '';
  const state = query.get('state') ?? '';
  const returnTo = query.get('returnTo') ?? '/';
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });

  useEffect(() => {
    if (!hostname) {
      setLoaded({ kind: 'error', message: 'Missing service hostname.' });
      return;
    }
    let active = true;
    void (async () => {
      const response = await fetch(`/v1/service-share/info?hostname=${encodeURIComponent(hostname)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!active) return;
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        setLoaded({ kind: 'error', message: body?.error ?? `The service answered ${response.status}.` });
        return;
      }
      const info = InfoSchema.parse(await response.json());
      document.title = `Open ${info.hostname} · GitSpace`;
      setLoaded({ kind: 'ready', info });
    })().catch((cause: unknown) => {
      if (active) setLoaded({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) });
    });
    return () => { active = false; };
  }, [hostname]);

  const signInUrl = (force = false) => {
    const url = new URL('/v1/service-share/sign-in', window.location.origin);
    url.searchParams.set('hostname', hostname);
    url.searchParams.set('state', state);
    url.searchParams.set('returnTo', returnTo);
    if (force) url.searchParams.set('force', '1');
    return url.href;
  };
  const gitSpaceAccessUrl = (() => {
    const url = new URL('/service-access', window.location.origin);
    url.searchParams.set('hostname', hostname);
    url.searchParams.set('state', state);
    url.searchParams.set('returnTo', returnTo);
    return url.href;
  })();

  if (loaded.kind === 'loading') {
    return <main className="flex min-h-dvh items-center justify-center bg-background p-6"><ThinkingIndicator aria-label="Checking service access" /></main>;
  }
  if (loaded.kind === 'error') {
    return <main className="flex min-h-dvh items-center justify-center bg-background p-6">
      <Card className="w-full max-w-lg">
        <CardHeader>
          <CardTitle>Service unavailable</CardTitle>
          <CardDescription>{loaded.message}</CardDescription>
        </CardHeader>
        <CardFooter className="gap-3">
          {hostname && state ? <Button variant="secondary" asChild><a href={gitSpaceAccessUrl}>Sign in with GitSpace</a></Button> : null}
        </CardFooter>
      </Card>
    </main>;
  }

  const { info } = loaded;
  const title = info.access === 'no-access'
    ? 'No access to this service'
    : info.access === 'allowed'
      ? 'Open shared service'
      : 'Sign in with GitHub to open this service';
  // The repositories are named only to someone who can read them, so to anyone else this says what is needed without them.
  const description = info.access === 'no-access'
    ? `@${info.login} cannot read every GitHub repository of the project this service belongs to, which opening it needs.`
    : info.access === 'allowed'
      ? `Signed in on GitHub as @${info.login}. Access verified for ${new Intl.ListFormat('en', { type: 'conjunction' }).format(info.repositories)}.`
      : 'This preview is shared with everyone who can read its project’s GitHub repositories. Sign in so GitSpace can check that you can.';

  return <main className="flex min-h-dvh items-center justify-center bg-background p-6">
    <Card className="w-full max-w-lg">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="break-all font-mono text-sm">{info.hostname}</p>
        {info.expiresAt ? <p className="text-xs text-muted-foreground">Share active until {new Date(info.expiresAt).toLocaleString()}.</p> : null}
      </CardContent>
      <CardFooter className="flex-wrap gap-3">
        {info.access === 'allowed' ? (
          <>
            <Button variant="primary" asChild><a href={signInUrl(false)}>Continue as @{info.login}</a></Button>
            <Button variant="secondary" asChild><a href={signInUrl(true)}>Switch GitHub account</a></Button>
          </>
        ) : (
          <Button variant="primary" asChild><a href={signInUrl(info.access === 'no-access')}>{info.access === 'no-access' ? 'Try another GitHub account' : 'Sign in with GitHub'}</a></Button>
        )}
        <Button variant="ghost" asChild><a href={gitSpaceAccessUrl}>Sign in with GitSpace</a></Button>
      </CardFooter>
    </Card>
  </main>;
}
