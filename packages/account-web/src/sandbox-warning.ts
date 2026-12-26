// Machines that run commands with no sandbox though nobody chose that, told once to each Owner and Admin (#173). The
// machine's card and Settings keep saying it.
import { reportedCommandSandbox } from '@gitspace/protocol/deployment';
import { useState } from 'react';
import type { Toast } from './toasts.js';

const TOLD_KEY = 'gitspace.unsandboxed-machines-told';

function toldMachines(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(TOLD_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [];
  } catch { return []; /* private mode or malformed */ }
}

export function useSandboxWarning(input: { manager: boolean; machines: readonly { id: string; label: string }[]; features: Readonly<Record<string, readonly string[]>> | undefined; onOpenMachines(): void }): Toast | null {
  const [told, setTold] = useState(toldMachines);
  if (!input.manager) return null;
  // A machine that reports nothing hasn't been updated yet: its card says so.
  const bare = input.machines.filter((machine) => !told.includes(machine.id) && reportedCommandSandbox(input.features?.[machine.id] ?? []) === 'none');
  if (!bare.length) return null;
  const dismiss = () => {
    const next = [...told, ...bare.map((machine) => machine.id)];
    setTold(next);
    try { window.localStorage.setItem(TOLD_KEY, JSON.stringify(next)); } catch { /* private mode: told again next time */ }
  };
  return {
    key: `unsandboxed:${bare.map((machine) => machine.id).join(',')}`, tone: 'warning', persistent: true,
    message: `Not sandboxed: ${bare.map((machine) => machine.label).join(', ')}. Commands in any workspace there can reach every project on it.`,
    action: { label: 'See machines', onClick: () => { dismiss(); input.onOpenMachines(); } }, onDismiss: dismiss,
  };
}
