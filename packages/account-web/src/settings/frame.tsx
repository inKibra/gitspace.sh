// The full-page frame of Settings: it replaces the app sidebar (there are never two sidebars). Its nav column starts
// with "← Back to work", then, for someone who manages a bot, "Settings for", then the page groups; the page sits beside
// it. At half width the nav narrows and long labels truncate (their full text in the tooltip).
import { Button, Select, SelectContent, SelectItem, SelectTrigger, type IconComponent } from '@gitspace/ui';
import { ArrowLeft } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { glyph } from '../glyph.js';

export function FullPage({ back, onBack, nav, children }: { back: string; onBack(): void; nav: ReactNode; children: ReactNode }) {
  return <div data-full-page="" className="flex min-h-0 flex-1 bg-background text-foreground">
    <aside aria-label="Settings navigation" className="flex w-52 shrink-0 flex-col gap-5 overflow-y-auto border-r border-border bg-surface-1 px-2.5 pb-6 pt-3 lg:w-64 lg:px-3">
      <Button variant="secondary" data-back="" leadingIcon={glyph(ArrowLeft)} onClick={onBack} className="w-full justify-start shadow-[inset_0_0_0_1px_var(--border)]">
        <span className="truncate">{back}</span>
      </Button>
      {nav}
    </aside>
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
  </div>;
}

export function NavGroup({ id, title, children }: { id: string; title: ReactNode; children: ReactNode }) {
  return <div className="flex flex-col gap-0.5" data-settings-group={id}>
    <span className="flex items-center gap-2 truncate px-2 pb-1 text-caption font-semibold uppercase tracking-wide text-muted-foreground">{title}</span>
    {children}
  </div>;
}

/** A page's nav entry: a link to its own address, so it opens in a new tab too; a plain click stays in place. */
export function NavItem({ id, label, icon: Icon, href, active, onOpen }: { id: string; label: string; icon: IconComponent; href: string; active: boolean; onOpen(): void }) {
  return <a href={href} data-settings-nav={id} title={label} aria-current={active ? 'page' : undefined}
    onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onOpen(); }}
    className={`flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[13px] ${active ? 'bg-active font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'}`}>
    <span className="shrink-0"><Icon size={15} strokeWidth={1.5} /></span><span className="truncate">{label}</span>
  </a>;
}

/** "Settings for": whose own pages the nav shows, the viewer's (first) or a bot's they manage, by principal id. Shown
 * only to someone who manages a bot (Q-B9). */
export function SettingsFor({ choices, current, onPick }: { choices: readonly { id: string; label: string }[]; current: string; onPick(id: string): void }) {
  return <div data-settings-for="" className="flex flex-col gap-1">
    <span className="px-2 text-caption font-semibold uppercase tracking-wide text-muted-foreground">Settings for</span>
    <Select value={current} onValueChange={onPick}>
      <SelectTrigger aria-label="Settings for" className="w-full" />
      <SelectContent>{choices.map((choice, index) => <SelectItem key={choice.id} value={choice.id} index={index}>{choice.label}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}
