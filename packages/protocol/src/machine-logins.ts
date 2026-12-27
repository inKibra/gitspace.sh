// Logins of a computer that single projects may use (#173). A workspace's commands have a home folder of their own,
// without the logins of the computer's user. Whoever may decide (`LoginDecider`) can let a project nobody else is in use
// one: everything that runs in the project's workspaces there can then use it, while the machine's sandbox is Full. In
// anything less a command can type into another project's terminal.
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
/** `features` as anybody may read them, and the logins in them, which only whoever may let them in does. */
export function withoutLogins(features: readonly string[]): { features: string[]; logins: MachineLogin[] } {
  const names = MACHINE_LOGINS.map(machineLoginFeature);
  return { features: features.filter(feature => !names.includes(feature)), logins: MACHINE_LOGINS.filter(login => features.includes(machineLoginFeature(login))) };
}
/** What a computer reports whose sandbox can let no login in: a Mac, where that hasn't been tried. */
export const NO_LOGINS_FEATURE = `${LOGIN_FEATURE}none`;

/** A login a project's workspaces on the machine use. */
export const machineLoginUseSchema = z.object({ projectId: z.string().min(1), login: machineLoginSchema });
export type MachineLoginUse = z.infer<typeof machineLoginUseSchema>;
/** What people set for the commands on a machine, as the machine reads it. `commandSandbox` is absent until somebody
 * chooses: the machine then takes its computer's default. `endEarlierAt`: when someone last asked for the end of what it
 * started before its sandbox applied. `loginsClaimedBy`: the principal who said that its logins are theirs
 * (`loginsAreMine`), which the machine isn't told. A login a later release knows is left out. */
export const machineCommandSettingsSchema = z.object({
  commandSandbox: commandSandboxSettingSchema.optional(),
  endEarlierAt: z.string().optional(),
  loginsClaimedBy: z.string().optional(),
  logins: z.array(z.unknown()).default([]).transform(uses => uses.flatMap(use => machineLoginUseSchema.safeParse(use).data ?? [])),
});
export type MachineCommandSettings = z.infer<typeof machineCommandSettingsSchema>;
/** The same, as the account answers the machine. `personal`: somebody may let its computer's logins into projects, so it
 * says which it finds. */
export const machineCommandsAnswerSchema = machineCommandSettingsSchema.extend({ personal: z.boolean().default(false) });
export type MachineCommandsAnswer = z.infer<typeof machineCommandsAnswerSchema>;

/** Whether the reader of a machine's settings may let its computer's logins into projects: `you`, or why nobody or
 * somebody else may. On a person's own computer it is that person. On the team's it is the team's Owner while there is
 * only one, and only if they connected the computer: whose logins it holds can't be told, and it may be somebody else's.
 * `connection-unknown`: that Owner reads it, the account keeps no record of who connected it, and they may once they say
 * that its logins are theirs (`loginsAreMine`). */
export const LOGIN_DECIDERS = ['you', 'several-owners', 'connected-by-other', 'connection-unknown', 'no'] as const;
export type LoginDecider = (typeof LOGIN_DECIDERS)[number];

/** What letting a project use a login means, said before it is allowed. */
export const LOGIN_MEANS = 'Everything agents and commands in this project run on this computer can use this login, with all its rights, and could send it elsewhere.';
/** The same for the logins whose tool renews them in files the project's commands can write, said beside it. */
export const LOGIN_CHANGES = 'For AWS and Cloudflare, a program in this project can also change what the tool finds there, and your own terminal would then use it.';
/** Whose they are on a computer that isn't one person's. */
export const LOGIN_WHOSE = 'These are the logins of the person this computer runs as.';
/** What the team's only Owner says before a login is let in where the account keeps no record of who connected `label`. */
export const loginsAreMine = (label: string) => `GitSpace doesn’t know who connected ${label}. I set it up, and the logins on it are mine.`;
/** What the sandbox leaves open, said where other people's projects run on the computer. */
export const LOGIN_PORTS = 'Other projects on this computer can reach the ports this project’s programs open, so a server of its own that uses the login can be asked from there.';
/** What taking it back leaves, said before it is taken back. */
export const LOGIN_TAKEN_BACK = 'What runs there with it is ended. A copy made meanwhile stays valid: if you have any doubt, renew the login at its provider.';
/** When that happens on a computer that is cut off, said there too. */
export const LOGIN_KEPT_OFFLINE = 'A computer that can’t reach GitSpace keeps the login until it does.';
/** What to use where a login isn't offered. */
export const LOGIN_INSTEAD = 'For a project with other members, add a project secret and use it in an approved script.';
