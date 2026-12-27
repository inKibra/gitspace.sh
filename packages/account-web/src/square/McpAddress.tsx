// GitSpace's MCP address as each app takes it: what to copy, and where it goes there.
import { InputCopy } from '@gitspace/ui';
import { useState } from 'react';

const CLIENTS = [
  { name: 'Claude Code', copy: (address: string) => `claude mcp add --scope user --transport http gitspace ${address}`, where: 'Run it in a terminal. Then type /mcp and sign in.' },
  { name: 'Claude', copy: (address: string) => address, where: 'In Claude: Connectors, Add custom connector.' },
  { name: 'ChatGPT', copy: (address: string) => address, where: 'On chatgpt.com: Plugins, +, Add custom MCP server. Your company may have to allow it.' },
] as const;

export function McpAddress({ address, onCopy }: { address: string; onCopy?: () => void }) {
  const [name, setName] = useState<(typeof CLIENTS)[number]['name']>('Claude Code');
  const client = CLIENTS.find((entry) => entry.name === name) ?? CLIENTS[0];
  return <div className="flex w-full min-w-0 flex-col gap-1.5">
    <div role="group" aria-label="Where you use it" className="-ml-2 flex gap-0.5">{CLIENTS.map((entry) => <button key={entry.name} type="button" aria-pressed={entry.name === name} onClick={() => setName(entry.name)}
      className={`whitespace-nowrap rounded-md px-2 py-1 text-[12.5px] font-medium pointer-coarse:min-h-9 ${entry.name === name ? 'bg-active text-foreground' : 'text-muted-foreground hover:bg-hover'}`}>{entry.name}</button>)}</div>
    <InputCopy key={client.name} value={client.copy(address)} size="compact" onCopy={onCopy} className="rounded-lg bg-muted pl-2.5 pr-1" />
    <p className="text-[12.5px] leading-snug text-muted-foreground">{client.where}</p>
  </div>;
}
