// A project's test people: made-up users of its app, who sign in through a pretend Google, Microsoft and so on in place of
// the real one. They exist only in the project's workspaces, and never get into GitSpace.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** `role`: what the app is told as their group. `email`: their address in the workspace asked for, whose mailbox gets
 * their mail; null where none was. */
export const TestPersonCodec = wire.object({ id: wire.string, name: wire.string, role: wire.string, email: wire.nullable(wire.string) });
export type TestPerson = InputOf<typeof TestPersonCodec>;

const SignInProviderIdCodec = wire.enum(['google', 'microsoft', 'okta', 'apple', 'github', 'slack']);
export type SignInProviderId = InputOf<typeof SignInProviderIdCodec>;
/** The names of the variables an app reads its client at a provider from. `issuer`: the provider's address. */
export const SignInNamesCodec = wire.object({ id: wire.string, secret: wire.string, issuer: wire.string });
export type SignInNames = InputOf<typeof SignInNamesCodec>;

/** Whom an app's test people can sign in through, in the order shown. `names`: what its variables are called until a
 * project says otherwise. `on`: whether it is on until then; an app may have real variables of the others' names. */
export const SIGN_IN_PROVIDERS: readonly { id: SignInProviderId; name: string; on: boolean; names: SignInNames }[] = [
  { id: 'google', name: 'Google', on: true, names: { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET', issuer: 'GOOGLE_ISSUER' } },
  { id: 'microsoft', name: 'Microsoft', on: false, names: { id: 'MICROSOFT_CLIENT_ID', secret: 'MICROSOFT_CLIENT_SECRET', issuer: 'MICROSOFT_ISSUER' } },
  { id: 'okta', name: 'Okta', on: false, names: { id: 'OKTA_CLIENT_ID', secret: 'OKTA_CLIENT_SECRET', issuer: 'OKTA_ISSUER' } },
  { id: 'apple', name: 'Apple', on: false, names: { id: 'APPLE_CLIENT_ID', secret: 'APPLE_CLIENT_SECRET', issuer: 'APPLE_ISSUER' } },
  { id: 'github', name: 'GitHub', on: false, names: { id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET', issuer: 'GITHUB_URL' } },
  { id: 'slack', name: 'Slack', on: false, names: { id: 'SLACK_CLIENT_ID', secret: 'SLACK_CLIENT_SECRET', issuer: 'SLACK_ISSUER' } },
];

/** A provider as a project has it. `on`: workspaces' commands get the variables, once there is somebody to sign in as. */
export const SignInProviderCodec = wire.object({ id: SignInProviderIdCodec, on: wire.boolean, names: SignInNamesCodec });
export type SignInProvider = InputOf<typeof SignInProviderCodec>;

/** `providers`: all of them, in the order of `SIGN_IN_PROVIDERS`. `mayChange`: the caller changes this. `leads`: who does,
 * by name. */
export const TestPeopleCodec = wire.object({ people: wire.array(TestPersonCodec), providers: wire.array(SignInProviderCodec), mayChange: wire.boolean, leads: wire.array(wire.string) });
export type TestPeople = InputOf<typeof TestPeopleCodec>;

export const TestPeopleChangeCodec = wire.union([
  wire.object({ kind: wire.literal('add'), name: wire.string, role: wire.string }),
  wire.object({ kind: wire.literal('remove'), id: wire.string }),
  wire.object({ kind: wire.literal('provider'), id: SignInProviderIdCodec, on: wire.boolean, names: SignInNamesCodec }),
]);
export type TestPeopleChange = InputOf<typeof TestPeopleChangeCodec>;

/** What a person is known by in addresses and to agents: their name as one word of an email address. */
export function testPersonId(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/gu, '-').slice(0, 16).replace(/^-+|-+$/gu, '');
}
