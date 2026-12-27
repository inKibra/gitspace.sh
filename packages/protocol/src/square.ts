// The square at the bottom left of every page: what a person can still set up, what's new, and tips, one card at a time.
// The server says which steps there are for them and which are done, read from what each is about; what's new and the tips
// are the page's own.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** In the order they come. `team-github`, `machine`, `team-slack` and `invite` are the team's, for Owners and Admins. */
export const SQUARE_STEPS = ['answer', 'start', 'inference', 'team-github', 'github', 'machine', 'mcp', 'plugin', 'secrets', 'chrome', 'skill', 'slack', 'team-slack', 'invite'] as const;
export type SquareStep = (typeof SQUARE_STEPS)[number];

/** `about`: what it is about in particular: the names of what is connected once done, the secrets asked for before. */
export const SquareStepCodec = wire.object({ id: wire.enum(SQUARE_STEPS), done: wire.boolean, about: wire.array(wire.string) });
export type SquareStepView = InputOf<typeof SquareStepCodec>;

/** `newsSince`: what's new is new to them after this time; null: all of it. `hidden`: they closed the square, which comes
 * back with the next news. */
export const SquareCodec = wire.object({ steps: wire.array(SquareStepCodec), newsSince: wire.nullable(wire.string), hidden: wire.boolean });
export type SquareView = InputOf<typeof SquareCodec>;

/** `news`: they saw what's new up to `at`. */
export const SquareChangeCodec = wire.union([wire.object({ kind: wire.literal('hide') }), wire.object({ kind: wire.literal('show') }), wire.object({ kind: wire.literal('news'), at: wire.string })]);
export type SquareChange = InputOf<typeof SquareChangeCodec>;
