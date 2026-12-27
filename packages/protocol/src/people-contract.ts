// What People & roles reads beyond the people themselves: what someone who left the team left behind
// (docs/TEAMS-DESIGN.md, "Leaving"), and cutting off what a lost device held.
import { sha256 } from '@noble/hashes/sha2.js';
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

// ── What someone left ──

/** What ended when someone left, for the list of what they left: `what` a step (`LEFT_STEPS`; a worker on a later release
 * may name others, which a page leaves out), `names` the things it ended, where they have names. */
export const LEFT_STEPS = ['signed-out', 'automations', 'agents', 'handles', 'shares', 'plugins', 'chromes', 'bots', 'github'] as const;
export type LeftStep = (typeof LEFT_STEPS)[number];
export function isLeftStep(value: string): value is LeftStep {
  return LEFT_STEPS.some((step) => step === value);
}
const LeftStepDoneCodec = wire.object({ what: wire.string, names: wire.array(wire.string) });
/** Someone who left the team, and what is theirs still. `by`: who removed them. `done`: what ended; `unfinished`: the
 * steps GitSpace has not finished yet and keeps trying (`LEFT_STEPS`). `machines`: their computers. `automations`: those
 * they had turned on, paused when they left, with what each runs. `workspaces`: those they were driving that nobody
 * drives since. `withoutLead`: projects whose only Lead they were. `stored`: the names of their own scripts, skills and
 * secrets, and whether their own chat with GitSpace has anything in it; nobody can use or read them. An Admin reads what
 * is in the projects they are in. */
export const LeftBehindCodec = wire.object({
  principalId: wire.string,
  name: wire.string,
  email: wire.nullable(wire.string),
  leftAt: wire.string,
  by: wire.object({ principalId: wire.string, name: wire.string }),
  done: wire.array(LeftStepDoneCodec),
  unfinished: wire.array(wire.string),
  machines: wire.array(wire.object({ machineId: wire.string, label: wire.string, online: wire.boolean })),
  automations: wire.array(wire.object({ projectId: wire.string, project: wire.string, automationId: wire.string, revision: wire.integer({ min: 1 }), name: wire.string, when: wire.string, does: wire.string })),
  workspaces: wire.array(wire.object({ projectId: wire.string, project: wire.string, workspaceId: wire.string, name: wire.string })),
  withoutLead: wire.array(wire.object({ projectId: wire.string, project: wire.string })),
  stored: wire.object({ scripts: wire.array(wire.string), skills: wire.array(wire.string), secrets: wire.array(wire.string), chat: wire.optional(wire.boolean) }),
});
export type LeftBehind = InputOf<typeof LeftBehindCodec>;
const words = new Intl.ListFormat('en-GB', { type: 'conjunction' });
/** How many things somebody left to sort out: their workspaces are one. */
export function leftCount(left: LeftBehind): number {
  return left.machines.length + left.automations.length + (left.workspaces.length ? 1 : 0);
}
/** Those things in words: "2 computers and 1 paused automation". */
export function leftWords({ machines, automations, workspaces }: LeftBehind): string {
  const counted = ([[machines.length, 'computer', ''], [automations.length, 'paused automation', ''], [workspaces.length, 'workspace', ' nobody is driving']] as const).filter(([count]) => count > 0);
  return words.format(counted.map(([count, one, more]) => `${count} ${one}${count === 1 ? '' : 's'}${more}`));
}

/** What a lost device held, cut off in one step: signed-in browsers, passkeys, MCP clients, the person's computers and
 * their Chromes, by id. */
export const CutOffFields = {
  devices: wire.array(wire.string), passkeys: wire.array(wire.string), mcpClients: wire.array(wire.string),
  machines: wire.array(wire.string), chromes: wire.array(wire.string),
};
export const CUT_OFF_KINDS = ['devices', 'passkeys', 'mcpClients', 'machines', 'chromes'] as const;
export type CutOff = Readonly<Record<(typeof CUT_OFF_KINDS)[number], readonly string[]>>;
/** What the step-up of a cut-off names after the person: a digest of everything it cuts off, in any order. */
export function cutOffDigest(cut: CutOff): string {
  const bytes = sha256(new TextEncoder().encode(JSON.stringify(CUT_OFF_KINDS.map((kind) => [...new Set(cut[kind])].sort()))));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** A sign-in link lasts a day. */
export const SIGN_IN_LINK_TTL_MS = 24 * 60 * 60_000;
/** How long after somebody else ended a person's last passkey a sign-in link for them takes a second Owner or the recovery
 * key, and how long someone must have had their team role to be that second person. */
export const SIGN_IN_LINK_WAIT_MS = 3 * 24 * 60 * 60_000;
