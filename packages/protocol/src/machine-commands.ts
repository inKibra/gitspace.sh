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

/** What people set for the commands of a project's workspaces, on every machine. `ownSandboxes`: programs may set up a
 * sandbox of their own; absent is no. */
export const projectCommandSettingsSchema = z.object({ ownSandboxes: z.boolean().optional() });
export type ProjectCommandSettings = z.infer<typeof projectCommandSettingsSchema>;

/** What a machine reads of both (`catalog.machine.commands`). `ownSandboxProjects`: the projects among those it holds a
 * workspace of whose programs may set up a sandbox of their own; an account on an earlier release names none. */
export const machineCommandsReadSchema = machineCommandSettingsSchema.extend({ ownSandboxProjects: z.array(z.string()).default([]) });
export type MachineCommandsRead = z.infer<typeof machineCommandsReadSchema>;
