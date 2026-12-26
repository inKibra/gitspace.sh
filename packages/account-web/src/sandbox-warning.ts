// Machines that run commands with no sandbox though nobody chose that, that stopped running them because they lost
// theirs, or that the team shares though their sandbox leaves gaps: told once to each Owner and Admin (#173). The
// machine's card and Settings keep saying it.
import { commandSandboxFeature, reportedCommandSandbox } from '@gitspace/protocol/deployment';
import { useState } from 'react';
import type { Toast } from './toasts.js';

const TOLD_KEY = 'gitspace.unsandboxed-machines-told';

function toldMachines(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(TOLD_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [];
  } catch { return []; /* private mode or malformed */ }
}

export function useSandboxWarning(input: { manager: boolean; machines: readonly { id: string; label: string; owner?: string }[]; features: Readonly<Record<string, readonly string[]>> | undefined; onOpenMachines(): void }): Toast | null {
  const [told, setTold] = useState(toldMachines);
  if (!input.manager) return null;
  // A machine still to be updated reports nothing, or what an older release measured and never applied: its card says so.
  const untold = input.machines.flatMap(({ id, label, owner }) => {
    const features = input.features?.[id] ?? [], report = reportedCommandSandbox(features);
    const which = features.includes(commandSandboxFeature('none')) ? 'bare' : report === 'lost' ? 'lost'
      : owner !== undefined ? null : report === 'partial' || report === 'restricted' ? 'short' : report === 'restart' ? 'restart' : null;
    const key = which === 'bare' ? id : `${which}:${id}`;
    return which === null || told.includes(key) ? [] : [{ key, label, which }];
  });
  if (!untold.length) return null;
  const dismiss = () => {
    const next = [...told, ...untold.map(({ key }) => key)];
    setTold(next);
    try { window.localStorage.setItem(TOLD_KEY, JSON.stringify(next)); } catch { /* private mode: told again next time */ }
  };
  const named = (which: (typeof untold)[number]['which']) => untold.filter((machine) => machine.which === which).map(({ label }) => label).join(', ');
  const bare = named('bare'), lost = named('lost'), short = named('short'), restart = named('restart');
  return {
    key: `unsandboxed:${untold.map(({ key }) => key).join(',')}`, tone: 'warning', persistent: true,
    message: [
      ...bare ? [`Not sandboxed: ${bare}. Commands in any workspace there can reach every project on it.`] : [],
      ...lost ? [`Commands stopped: ${lost}. GitSpace can’t sandbox commands there any more, so it runs none.`] : [],
      ...short ? [`Not enough for several projects: ${short}. Its sandbox leaves gaps between them, and its card says how to close them.`] : [],
      ...restart ? [`Full once the computer restarts: ${restart}. Until then, a program from before the sandbox could still run outside it.`] : [],
    ].join(' '),
    action: { label: 'See machines', onClick: () => { dismiss(); input.onOpenMachines(); } }, onDismiss: dismiss,
  };
}
