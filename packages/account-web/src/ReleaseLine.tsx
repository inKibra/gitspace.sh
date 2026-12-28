// The account's release as one line: above the person's name in the sidebar, and, while something goes on with it, in the
// header of the Board and the Inbox. A newer page is loaded with a click; anything else opens Releases.
import { Button, SidebarMenu, SidebarMenuButton, SidebarMenuItem, ThinkingIndicator } from '@gitspace/ui';
import { Rocket02 } from '@untitledui/icons';
import { glyph } from './glyph.js';
import type { ReleaseLine } from './release.js';

const LaunchGlyph = glyph(Rocket02);

function Words({ line }: { line: ReleaseLine }) {
  return <span className="flex min-w-0 items-center gap-1.5">
    <span className="truncate" title={line.text}>{line.text}</span>
    {line.tone === 'ready' ? <span className="shrink-0 font-medium text-[#6B97FF]">Reload</span> : null}
    {line.tone === 'moving' ? <ThinkingIndicator size="compact" className="shrink-0 p-0 [&>span[aria-hidden]]:hidden" /> : null}
  </span>;
}

export function ReleaseRow({ line, onOpen }: { line: ReleaseLine; onOpen(): void }) {
  return <SidebarMenu><SidebarMenuItem>
    <SidebarMenuButton size="sm" icon={LaunchGlyph} data-release={line.tone} onClick={() => line.tone === 'ready' ? window.location.reload() : onOpen()}
      className={line.tone === 'failed' ? 'text-destructive [&_span]:text-destructive' : undefined}><Words line={line} /></SidebarMenuButton>
  </SidebarMenuItem></SidebarMenu>;
}

export function ReleaseNotice({ line, onOpen }: { line: ReleaseLine; onOpen(): void }) {
  if (line.tone === 'still') return null;
  return <Button variant="ghost" size="compact" data-release={line.tone} onClick={() => line.tone === 'ready' ? window.location.reload() : onOpen()}
    className={`min-w-0 ${line.tone === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}><Words line={line} /></Button>;
}
