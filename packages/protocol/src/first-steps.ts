// Settings › First steps: what helps somebody new to a team get their agents ready, as a list they can leave and come
// back to. The team's first Owner has the team's steps too. A step is read from what it is about, so it ticks itself
// whoever did it; only a name and email left as they are take the person's word.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

export const FIRST_STEPS = ['name', 'github', 'inference', 'machine', 'invite', 'git', 'passkey', 'secrets', 'skill', 'plugin', 'chrome', 'account'] as const;
export type FirstStep = (typeof FIRST_STEPS)[number];

/** `whose`: the team's, or the person's own. `optional`: it holds nobody up. `about`: what it is about in particular,
 * such as the secrets asked for. */
export const FirstStepCodec = wire.object({ id: wire.enum(FIRST_STEPS), whose: wire.enum(['team', 'yours']), done: wire.boolean, optional: wire.boolean, about: wire.nullable(wire.string) });
export type FirstStepView = InputOf<typeof FirstStepCodec>;

/** `code`: the person works in the code of a project, so the examples are a programmer's. `machine`: the team's machine
 * that runs their work, named so nobody thinks they need one. */
export const FirstStepsCodec = wire.object({ steps: wire.array(FirstStepCodec), code: wire.boolean, machine: wire.nullable(wire.string) });
export type FirstStepsView = InputOf<typeof FirstStepsCodec>;

/** `begin`: somebody new opened GitSpace for the first time. `keep`: a step needs nothing done. `dismiss`: the list goes
 * for good; each step stays on its own page. */
export const FirstStepsChangeCodec = wire.union([wire.object({ kind: wire.literal('begin') }), wire.object({ kind: wire.literal('dismiss') }), wire.object({ kind: wire.literal('keep'), step: wire.enum(['git']) })]);
export type FirstStepsChange = InputOf<typeof FirstStepsChangeCodec>;
