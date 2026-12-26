// Machines that run commands with no sandbox though nobody chose that, or that stopped running them because they lost
// theirs, told once to each Owner and Admin (#173). The machine's card and Settings keep saying it.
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
  const untold = input.machines.flatMap(({ id, label }) => {
    const report = reportedCommandSandbox(input.features?.[id] ?? []);
    const key = report === 'none' ? id : report === 'lost' ? `lost:${id}` : null;
    return key === null || told.includes(key) ? [] : [{ key, label, lost: report === 'lost' }];
  });
  if (!untold.length) return null;
  const dismiss = () => {
    const next = [...told, ...untold.map(({ key }) => key)];
    setTold(next);
    try { window.localStorage.setItem(TOLD_KEY, JSON.stringify(next)); } catch { /* private mode: told again next time */ }
  };
  const named = (lost: boolean) => untold.filter((machine) => machine.lost === lost).map(({ label }) => label).join(', ');
  const bare = named(false), lost = named(true);
  return {
    key: `unsandboxed:${untold.map(({ key }) => key).join(',')}`, tone: 'warning', persistent: true,
    message: [
      ...bare ? [`Not sandboxed: ${bare}. Commands in any workspace there can reach every project on it.`] : [],
      ...lost ? [`Commands stopped: ${lost}. GitSpace can’t sandbox commands there any more, so it runs none.`] : [],
    ].join(' '),
    action: { label: 'See machines', onClick: () => { dismiss(); input.onOpenMachines(); } }, onDismiss: dismiss,
  };
}
