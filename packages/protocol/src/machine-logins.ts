// Logins of a person's own computer that its owner lets single projects use (#173). A workspace's commands have a home
// folder of their own, without the logins of the computer's user. On a computer that belongs to a person, that person
// may let a project they are alone in use one: everything that runs in the project's workspaces there can then use it.
import { z } from 'zod';
import { commandSandboxSettingSchema } from './deployment.js';

/** The tools whose login can be let in. Each keeps it in files of its own, apart from anything else private. */
export const MACHINE_LOGINS = ['aws', 'wrangler', 'pscale', 'pulumi'] as const;
export const machineLoginSchema = z.enum(MACHINE_LOGINS);
export type MachineLogin = z.infer<typeof machineLoginSchema>;
export const MACHINE_LOGIN_NAMES: Readonly<Record<MachineLogin, string>> = { aws: 'AWS', wrangler: 'Cloudflare (wrangler)', pscale: 'PlanetScale (pscale)', pulumi: 'Pulumi' };

const LOGIN_FEATURE = 'login:';
/** A login a machine found on its computer, as its `features` report it: the tool, nothing of the login. */
export function machineLoginFeature(login: MachineLogin): string { return `${LOGIN_FEATURE}${login}`; }
export function reportedMachineLogins(features: readonly string[]): MachineLogin[] {
  return MACHINE_LOGINS.filter(login => features.includes(machineLoginFeature(login)));
}
/** What a computer reports whose sandbox can let no login in: a Mac, where that hasn't been tried. */
export const NO_LOGINS_FEATURE = `${LOGIN_FEATURE}none`;

/** A login a project's workspaces on the machine use. */
export const machineLoginUseSchema = z.object({ projectId: z.string().min(1), login: machineLoginSchema });
export type MachineLoginUse = z.infer<typeof machineLoginUseSchema>;
/** What people set for the commands on a machine, as the machine reads it. `commandSandbox` is absent until somebody
 * chooses: the machine then takes its computer's default. `endEarlierAt`: when someone last asked for the end of what it
 * started before its sandbox applied. A login a later release knows is left out. */
export const machineCommandSettingsSchema = z.object({
  commandSandbox: commandSandboxSettingSchema.optional(),
  endEarlierAt: z.string().optional(),
  logins: z.array(z.unknown()).default([]).transform(uses => uses.flatMap(use => machineLoginUseSchema.safeParse(use).data ?? [])),
});
export type MachineCommandSettings = z.infer<typeof machineCommandSettingsSchema>;
/** The same, as the account answers the machine. `personal`: the computer is somebody's own, so it says which logins it
 * finds. */
export const machineCommandsAnswerSchema = machineCommandSettingsSchema.extend({ personal: z.boolean().default(false) });
export type MachineCommandsAnswer = z.infer<typeof machineCommandsAnswerSchema>;

/** What letting a project use a login means, said before it is allowed. */
export const LOGIN_MEANS = 'Everything agents and commands in this project run on this computer can use this login, with all its rights, and could send it elsewhere.';
/** The same for the logins whose tool renews them in files the project's commands can write, said beside it. */
export const LOGIN_CHANGES = 'For AWS and Cloudflare, a program in this project can also change what the tool finds there, and your own terminal would then use it.';
/** What taking it back leaves, said before it is taken back. */
export const LOGIN_TAKEN_BACK = 'What runs there with it is ended. A copy made meanwhile stays valid: if you have any doubt, renew the login at its provider.';
/** When that happens on a computer that is cut off, said there too. */
export const LOGIN_KEPT_OFFLINE = 'A computer that can’t reach GitSpace keeps the login until it does.';
/** What to use where a login isn't offered. */
export const LOGIN_INSTEAD = 'For a project with other members, add a project secret and use it in an approved script.';
