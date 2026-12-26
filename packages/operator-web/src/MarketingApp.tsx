import { platformSiteUrl } from '@gitspace/protocol-environment/domains';
import { installDomains } from './install-domains.js';
import { Badge, Button, Card, CardContent } from '@gitspace/ui';
import { ArrowRight, CheckCircle, Server01 } from '@untitledui/icons';
import { DOCS_URL } from './docs-url.js';
import { MarketingFooter, MarketingNav } from './MarketingChrome.js';
import { AskSection, CapabilityMatrix, ChainSection, OmpSection, PricingSection, SelfModificationSection, WorkspaceProductsSection } from './MarketingTour.js';

export function MarketingApp() {
  return <main className="h-dvh overflow-x-hidden overflow-y-auto bg-background text-foreground antialiased">
    <MarketingNav />

    <section className="mx-auto grid w-full max-w-7xl gap-12 px-6 pb-20 pt-20 lg:grid-cols-[1.1fr_0.9fr] lg:px-10 lg:pb-28 lg:pt-28">
      <div className="max-w-3xl">
        <Badge color="gray">Self-modifying workspaces across your fleet</Badge>
        <h1 className="mt-6 text-balance text-[clamp(3rem,7vw,6.75rem)] font-semibold leading-[0.94] tracking-[-0.055em]">A workspace that can modify itself.</h1>
        <p className="mt-7 max-w-2xl text-pretty text-subtitle leading-relaxed text-muted-foreground">GitSpace spans machines you own and cloud resources you create. You or your agent can change it in place from a GitSpace workspace, without interrupting other accounts or active work.</p>
        <div className="mt-9 flex flex-wrap gap-3">
          <a href={platformSiteUrl(installDomains())}><Button variant="primary" size="lg">Use invitation <ArrowRight width={18} height={18} /></Button></a>
          <a href="https://github.com/inKibra/gitspace.sh" rel="noreferrer"><Button variant="secondary" size="lg">View source</Button></a>
        </div>
      </div>
      <Card className="self-end bg-surface-2 shadow-surface-3">
        <CardContent className="p-6 lg:p-8">
          <div className="flex items-center gap-3 text-body font-medium"><Server01 width={19} height={19} /> Workspace placement</div>
          <div className="mt-7 space-y-3">
            {[
              ['Studio', 'Online', 'docker · production', 'bg-emerald-500'],
              ['Home server', 'Online', 'storage · long-running', 'bg-emerald-500'],
              ['Cloud machine', 'Stopped', 'temporary · saved workspaces', 'bg-amber-500'],
            ].map(([machine, state, capabilities, tone]) => <div key={machine} className="flex min-h-14 items-center justify-between gap-4 rounded-lg bg-surface-3 px-4 shadow-surface-1">
              <span className="min-w-0"><strong className="block truncate text-body font-medium">{machine}</strong><span className="block truncate font-mono text-[11px] text-muted-foreground">{capabilities}</span></span><span className="flex shrink-0 items-center gap-2 text-caption text-muted-foreground"><span className={`size-1.5 rounded-full ${tone}`} />{state}</span>
            </div>)}
          </div>
          <p className="mt-6 text-pretty text-caption leading-relaxed text-muted-foreground">Closed workspaces persist in cloud storage. Opening one places it on a machine with the capabilities the work requires.</p>
        </CardContent>
      </Card>
    </section>
    <SelfModificationSection />

    <section className="mx-auto w-full max-w-7xl px-6 py-20 lg:px-10 lg:py-28">
      <div className="max-w-3xl">
        <Badge color="gray">From intent to operation</Badge>
        <h2 className="mt-5 text-balance text-[clamp(2.5rem,5vw,4.5rem)] font-semibold leading-[1] tracking-[-0.045em]">The whole agent workflow stays with the workspace.</h2>
        <p className="mt-5 max-w-2xl text-pretty text-subtitle leading-relaxed text-muted-foreground">GitSpace keeps the goal, context, implementation, review evidence, and running services together. You can see what changed and why without reconstructing the work from chat logs.</p>
      </div>
      <ol className="mt-12 grid gap-px overflow-hidden rounded-xl bg-border shadow-surface-2 sm:grid-cols-2 lg:grid-cols-5">
        {[
          ['01', 'Plan', 'Turn intent into a goal, observable requirements, and a review rubric.'],
          ['02', 'Context', 'Keep decisions, dependencies, setup, and durable notes next to the code.'],
          ['03', 'Implement', 'Run a main agent and focused side agents on the machine that holds the workspace.'],
          ['04', 'Review', 'Read the diff with its journal, evidence, review threads, and review guide.'],
          ['05', 'Operate', 'Watch services, events, releases, and ownership after the code is written.'],
        ].map(([number, title, description]) => <li key={title} className="bg-surface-1 p-6">
          <span className="font-mono text-caption text-muted-foreground">{number}</span>
          <h3 className="mt-8 text-title font-semibold tracking-tight">{title}</h3>
          <p className="mt-3 text-pretty text-body leading-relaxed text-muted-foreground">{description}</p>
        </li>)}
      </ol>
    </section>
    <ChainSection />
    <WorkspaceProductsSection />
    <OmpSection />
    <AskSection />

    <section className="mx-auto grid w-full max-w-7xl gap-12 px-6 py-20 lg:grid-cols-[0.85fr_1.15fr] lg:px-10 lg:py-28">
      <div className="max-w-xl">
        <Badge color="gray">Fleet signal</Badge>
        <h2 className="mt-5 text-balance text-[clamp(2.5rem,5vw,4.5rem)] font-semibold leading-[1] tracking-[-0.045em]">Know where to look before you interrupt anyone.</h2>
        <p className="mt-5 text-pretty text-subtitle leading-relaxed text-muted-foreground">GitSpace reduces a fleet to the states that need a decision: working, waiting, needs attention, or failed. The workspace row also tells you which machine owns the work.</p>
        <p className="mt-6 text-pretty text-body leading-relaxed text-muted-foreground">This view exists because an idle agent hidden in a terminal is wasted time. The browser keeps the signal visible without turning every transcript into a meeting.</p>
      </div>
      <Card className="bg-surface-2 shadow-surface-3">
        <CardContent className="p-3 sm:p-5">
          <div className="flex items-center justify-between px-3 pb-3 pt-1 text-caption text-muted-foreground"><span>Active workspaces</span><span>4 across 3 machines</span></div>
          <div className="space-y-2">
            {[
              ['checkout-redesign', 'Shop', 'Working', 'Desktop', 'bg-emerald-500'],
              ['relay-hardening', 'GitSpace', 'Needs attention', 'Studio', 'bg-orange-500'],
              ['docs-refresh', 'GitSpace', 'Waiting', 'Cloud machine', 'bg-blue-500'],
              ['release-check', 'API', 'Failed', 'Home server', 'bg-red-500'],
            ].map(([workspace, project, state, machine, color]) => <div key={workspace} className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-lg bg-surface-3 px-4 shadow-surface-1">
              <span className="min-w-0"><strong className="block truncate text-body font-medium">{workspace}</strong><span className="block truncate text-caption text-muted-foreground">{project} · {machine}</span></span>
              <span className="flex items-center gap-2 whitespace-nowrap text-caption text-muted-foreground"><span className={`size-1.5 rounded-full ${color}`} />{state}</span>
            </div>)}
          </div>
        </CardContent>
      </Card>
    </section>

    <section className="bg-surface-2 py-20 lg:py-28">
      <div className="mx-auto w-full max-w-7xl px-6 lg:px-10">
        <div className="max-w-3xl">
          <Badge color="gray">Evidence, not vibes</Badge>
          <h2 className="mt-5 text-balance text-[clamp(2.5rem,5vw,4.5rem)] font-semibold leading-[1] tracking-[-0.045em]">A completion claim is not a review.</h2>
          <p className="mt-5 max-w-2xl text-pretty text-subtitle leading-relaxed text-muted-foreground">The goal defines what must be true. Evidence records what was exercised. The journal preserves decisions, and the review guide turns the final diff into a reviewable story.</p>
        </div>
        <div className="mt-12 grid gap-6 lg:grid-cols-2">
          <Card className="bg-surface-1 shadow-surface-3"><CardContent className="p-6 lg:p-8">
            <div className="flex items-center justify-between"><span className="text-body font-semibold">Goal requirements</span><Badge color="green">2 proven</Badge></div>
            <div className="mt-6 space-y-3">
              {[
                ['Workspace status survives a reload', 'Browser smoke run · 42s'],
                ['Failed services identify their owner', 'Runtime output · service-api'],
              ].map(([requirement, proof]) => <div key={requirement} className="rounded-lg bg-surface-2 p-4 shadow-surface-1">
                <span className="flex items-start gap-2 text-body font-medium"><CheckCircle className="mt-0.5 shrink-0 text-emerald-600" width={17} height={17} />{requirement}</span>
                <span className="mt-2 block pl-6 font-mono text-caption text-muted-foreground">{proof}</span>
              </div>)}
            </div>
          </CardContent></Card>
          <Card className="bg-surface-1 shadow-surface-3"><CardContent className="p-6 lg:p-8">
            <div className="flex items-center justify-between"><span className="text-body font-semibold">Phase journal</span><span className="text-caption text-muted-foreground">append-only narrative</span></div>
            <ol className="mt-6 space-y-5 border-l border-border pl-5">
              {[
                ['PLAN', 'Defined status ownership and reload behavior.'],
                ['CODE', 'Kept placement routing separate from display state.'],
                ['VERIFY', 'Attached the browser run and service failure output.'],
              ].map(([phase, note]) => <li key={phase} className="relative"><span className="absolute -left-[1.45rem] top-1.5 size-2 rounded-full bg-foreground" /><span className="font-mono text-caption text-muted-foreground">{phase}</span><p className="mt-1 text-body leading-relaxed">{note}</p></li>)}
            </ol>
          </CardContent></Card>
        </div>
      </div>
    </section>

    <section className="bg-surface-2 py-20 lg:py-28">
      <div className="mx-auto grid w-full max-w-7xl gap-12 px-6 lg:grid-cols-[0.9fr_1.1fr] lg:px-10">
        <div className="max-w-xl">
          <Badge color="gray">Shipped is not done</Badge>
          <h2 className="mt-5 text-balance text-[clamp(2.5rem,5vw,4.5rem)] font-semibold leading-[1] tracking-[-0.045em]">The workspace stays useful after the code lands.</h2>
          <p className="mt-5 text-pretty text-subtitle leading-relaxed text-muted-foreground">A merged diff can still leave a failed service, a stale release, or an unanswered review thread. GitSpace keeps those signals attached to the workspace until someone resolves them.</p>
          <p className="mt-6 text-pretty text-body leading-relaxed text-muted-foreground">Move the workspace through plan, work, review, and ship. Archive it when the work is truly quiet, not when an agent prints “done.”</p>
        </div>
        <Card className="bg-surface-1 shadow-surface-3"><CardContent className="p-6 lg:p-8">
          <div className="flex items-center justify-between"><span className="text-body font-semibold">release-check</span><Badge color="orange">Needs attention</Badge></div>
          <div className="mt-6 divide-y divide-border rounded-lg bg-surface-2 px-4 shadow-surface-1">
            {[
              ['Release', 'channel · active'],
              ['Service', 'api · exited'],
              ['Review', '1 unresolved thread'],
              ['Evidence', 'browser run attached'],
            ].map(([label, value]) => <div key={label} className="flex min-h-14 items-center justify-between gap-4"><span className="text-caption text-muted-foreground">{label}</span><span className="text-right font-mono text-caption">{value}</span></div>)}
          </div>
          <div className="mt-5 flex flex-wrap gap-2"><Badge color="gray">Journal</Badge><Badge color="gray">Review guide</Badge><Badge color="gray">Events</Badge><Badge color="gray">Artifacts</Badge></div>
        </CardContent></Card>
      </div>
    </section>

    <section className="mx-auto w-full max-w-7xl px-6 py-20 lg:px-10 lg:py-28">
      <div className="max-w-3xl">
        <Badge color="gray">Built from real work</Badge>
        <h2 className="mt-5 text-balance text-[clamp(2.5rem,5vw,4.5rem)] font-semibold leading-[1] tracking-[-0.045em]">The workflow came from running agents, not watching demos.</h2>
        <p className="mt-5 max-w-2xl text-pretty text-subtitle leading-relaxed text-muted-foreground">inkibra uses GitSpace to build GitSpace. The rough edges that cost attention become product surfaces.</p>
      </div>
      <div className="mt-12 grid gap-px overflow-hidden rounded-xl bg-border shadow-surface-2 md:grid-cols-3">
        {[
          ['Fleet status', 'because a finished or blocked agent should not disappear inside an old terminal tab.'],
          ['Native questions', 'because a decision should arrive as a clear form, not a prompt buried in streaming output.'],
          ['Review guides', 'because reviewers need the reason and proof behind a diff, not another generated file list.'],
        ].map(([title, reason]) => <article key={title} className="bg-surface-1 p-6 lg:p-8"><h3 className="text-title font-semibold tracking-tight">{title}</h3><p className="mt-3 text-pretty text-body leading-relaxed text-muted-foreground">{reason}</p></article>)}
      </div>
    </section>
    <CapabilityMatrix />

    <section className="mx-auto grid w-full max-w-7xl gap-6 px-6 py-20 lg:grid-cols-2 lg:px-10 lg:py-28">
      <Card className="bg-surface-2 shadow-surface-3"><CardContent className="p-7 lg:p-9">
        <Badge color="gray">Cryptographic authority</Badge>
        <h2 className="mt-5 text-balance text-display font-semibold tracking-tight">Every device proves who authorized it.</h2>
        <p className="mt-5 text-pretty text-body leading-relaxed text-muted-foreground">Your root Ed25519 key signs grants for machines and browsers. Browser keys are non-extractable, requests are signed, credentials are sealed to machine keys, and GitSpace’s own service encrypts your drive files at rest with keys your team’s vault holds.</p>
        <a href={`${DOCS_URL}/security/remote-access`} className="mt-8 inline-flex min-h-10 items-center gap-2 text-body font-medium">Read the security boundaries <ArrowRight width={16} height={16} /></a>
      </CardContent></Card>
      <Card className="bg-foreground text-background shadow-surface-3"><CardContent className="p-7 lg:p-9">
        <Badge color="gray">Source available</Badge>
        <h2 className="mt-5 text-balance text-display font-semibold tracking-tight">Run the agent runtime on machines you control.</h2>
        <p className="mt-5 text-pretty text-body leading-relaxed opacity-70">GitSpace is built by inkibra and developed in the open. Read the package code, enroll your own machines, and keep each repository on the machine that owns its workspace.</p>
        <div className="mt-8 flex flex-wrap gap-3"><a href={`${DOCS_URL}/getting-started`}><Button variant="secondary">Read the docs</Button></a><a href="https://github.com/inKibra/gitspace.sh"><Button variant="secondary">View GitHub</Button></a></div>
      </CardContent></Card>
    </section>
    <PricingSection />

    <section id="start" className="mx-auto w-full max-w-4xl px-6 py-20 lg:py-28">
      <div className="mx-auto max-w-2xl text-center">
        <Badge color="gray">Invite only</Badge>
        <h2 className="mt-5 text-balance text-display font-semibold tracking-tight">Create your GitSpace team.</h2>
        <p className="mt-4 text-pretty text-body text-muted-foreground">Bring your invitation and choose your permanent handle, or recover a team with your saved key. No installation is required to create your team.</p>
        <a href={platformSiteUrl(installDomains())} className="mt-8 inline-block"><Button variant="primary" size="lg">Use invitation <ArrowRight width={18} height={18} /></Button></a>
      </div>
    </section>
    <MarketingFooter />
  </main>;
}
