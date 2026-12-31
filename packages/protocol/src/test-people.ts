// A project's test people: made-up users of its app, who sign in through a pretend Google in place of the real one. They
// exist only in the project's workspaces, and never get into GitSpace.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** `role`: what the app is told as their group. `email`: their address in the workspace asked for, whose mailbox gets
 * their mail; null where none was. */
export const TestPersonCodec = wire.object({ id: wire.string, name: wire.string, role: wire.string, email: wire.nullable(wire.string) });
export type TestPerson = InputOf<typeof TestPersonCodec>;

/** The names of the variables an app reads its Google client from. */
export const GoogleNamesCodec = wire.object({ id: wire.string, secret: wire.string, issuer: wire.string });
export type GoogleNames = InputOf<typeof GoogleNamesCodec>;
export const GOOGLE_NAMES: GoogleNames = { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET', issuer: 'GOOGLE_ISSUER' };

/** `google.on`: workspaces' commands get the variables, once there is somebody to sign in as. `mayChange`: the caller
 * changes this. `leads`: who does, by name. */
export const TestPeopleCodec = wire.object({ people: wire.array(TestPersonCodec), google: wire.object({ on: wire.boolean, names: GoogleNamesCodec }), mayChange: wire.boolean, leads: wire.array(wire.string) });
export type TestPeople = InputOf<typeof TestPeopleCodec>;

export const TestPeopleChangeCodec = wire.union([
  wire.object({ kind: wire.literal('add'), name: wire.string, role: wire.string }),
  wire.object({ kind: wire.literal('remove'), id: wire.string }),
  wire.object({ kind: wire.literal('google'), on: wire.boolean, names: GoogleNamesCodec }),
]);
export type TestPeopleChange = InputOf<typeof TestPeopleChangeCodec>;

/** What a person is known by in addresses and to agents: their name as one word of an email address. */
export function testPersonId(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/gu, '-').slice(0, 16).replace(/^-+|-+$/gu, '');
}
