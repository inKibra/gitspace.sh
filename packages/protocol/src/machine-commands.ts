import { z } from 'zod';
import { commandSandboxSettingSchema } from './deployment.js';

/** What people set for the commands on a machine, as the machine reads it. `commandSandbox` is absent until somebody
 * chooses: the machine then takes its computer's default. `endEarlierAt`: when someone last asked for the end of what it
 * started before its sandbox applied. */
export const machineCommandSettingsSchema = z.object({
  commandSandbox: commandSandboxSettingSchema.optional(),
  endEarlierAt: z.string().optional(),
});
export type MachineCommandSettings = z.infer<typeof machineCommandSettingsSchema>;
