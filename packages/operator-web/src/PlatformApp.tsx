import { siteUrl } from '@gitspace/protocol-environment/domains';
import { Badge, Button } from '@gitspace/ui';
import { AccountStart } from './AccountStart.js';
import { DOCS_URL } from './docs-url.js';
import { installDomains } from './install-domains.js';

/** The platform site (`platform.<account>`): account creation and recovery at `/`. */
export function PlatformApp() {
  const path = window.location.pathname.replace(/\/$/u, '') || '/';
  return <main className="h-dvh overflow-x-hidden overflow-y-auto bg-background text-foreground antialiased">
    <header className="mx-auto flex w-full max-w-4xl items-center justify-between gap-4 px-6 py-5">
      <a href={siteUrl(installDomains())} className="text-title font-semibold tracking-tight">GitSpace</a>
      <a href={DOCS_URL} className="flex min-h-10 items-center rounded-lg px-3 text-body text-muted-foreground hover:bg-surface-2 hover:text-foreground">Docs</a>
    </header>
    {path === '/'
      ? <AccountStart />
      : <section className="mx-auto w-full max-w-3xl px-6 py-28 text-center">
        <Badge color="gray">404</Badge>
        <h1 className="mt-5 text-display font-semibold">That page does not exist.</h1>
        <a href="/" className="mt-8 inline-block"><Button variant="primary">Create or recover an account</Button></a>
      </section>}
  </main>;
}
