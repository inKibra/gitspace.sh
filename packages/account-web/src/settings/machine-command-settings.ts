// What people set for the commands on a machine, as its panel reads it.
import type { CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { useEffect, useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { refusalOf } from './team-kit.js';

interface CommandSettings { commandSandbox?: CommandSandboxSetting }

/** A machine's settings for its commands, read when its panel opens and after each change to it (`busy` ends). `value` is
 * null until they are read. */
export function useCommandSettings(machineId: string, busy: boolean): { value: CommandSettings | null; error: string | null } {
  const [value, setValue] = useState<CommandSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (busy) return;
    let live = true;
    const refused = (cause: unknown) => { if (live) setError(refusalOf(cause, 'Read its command settings')); };
    rpcClient.machine.commandSettings({ machineId }).then((answer) => {
      if (answer.status === 'error') { refused(answer.error); return; }
      if (live) { setValue(answer.value); setError(null); }
    }, refused);
    return () => { live = false; };
  }, [machineId, busy]);
  return { value, error };
}
