/**
 * Signing in from a workspace: a command-line tool there opens a provider's page, and the provider sends the browser
 * back to an address on the tool's own computer (`http://127.0.0.1:<port>/…`). GitSpace catches the page, asks the
 * person whose command it is, opens it in their browser, and hands the address they come back to over to the one
 * program that waits at that port, in that workspace.
 *
 * The address carries a code that is worth the login. It is never stored, logged or shown to an agent; what is kept of
 * a sign-in is its link, which the tool prints itself.
 */
import { z } from 'zod';
import { RuntimeAttachmentLeaseSchema } from './machine-controls.js';

/** How long a sign-in waits for its person. */
export const SIGN_IN_TTL_MS = 10 * 60_000;
/** Where the card's requests go (`SignInPageRequestSchema`), and where a machine takes the account's (`MachineSignInSchema`). */
export const SIGN_IN_API_PATH = '/api/sign-in';
export const MACHINE_SIGN_IN_PATH = '/runtime/sign-in';
const LINK_MAX = 8192;
/** The longest answer a page posts to a tool, URL-encoded. */
const SIGN_IN_FORM_MAX = 16_384;

/** An address on a tool's own computer. */
export const LoopbackAddressSchema = z.strictObject({ host: z.enum(['127.0.0.1', 'localhost', '[::1]']), port: z.number().int().min(1).max(65535), path: z.string().startsWith('/').max(2048) });
export type LoopbackAddress = z.infer<typeof LoopbackAddressSchema>;
/** How a sign-in's page answers its tool. `address`: it sends the browser to `address`, with `state` when the link has
 * one. `form`: it posts the answer there, so the address alone lacks it. `none`: not through the browser. */
export const SignInWaySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('address'), address: LoopbackAddressSchema, state: z.string().max(4096).nullable() }),
  z.strictObject({ kind: z.literal('form'), address: LoopbackAddressSchema, state: z.string().max(4096).nullable() }),
  z.strictObject({ kind: z.literal('none') }),
]);
export type SignInWay = z.infer<typeof SignInWaySchema>;
/** A way that ends at an address on the tool's computer. */
export type SignInReturn = Exclude<SignInWay, { kind: 'none' }>;
/** A page a tool opens: its address, the site a person knows it by, and how it answers. */
export const SignInLinkSchema = z.strictObject({ url: z.url().max(LINK_MAX), site: z.string().min(1).max(253), way: SignInWaySchema });
export type SignInLink = z.infer<typeof SignInLinkSchema>;

/** The one value of `name` in `query`; null without it, undefined with several. */
function single(query: URLSearchParams, name: string): string | null | undefined {
  const values = query.getAll(name);
  return values.length > 1 ? undefined : values[0] ?? null;
}

function wayBack(query: URLSearchParams): SignInWay {
  const none: SignInWay = { kind: 'none' };
  const redirect = single(query, 'redirect_uri'), state = single(query, 'state'), mode = single(query, 'response_mode');
  const url = redirect ? URL.parse(redirect) : null;
  // An address with no port, or with something of its own after the path, is none a tool here could be told apart by.
  if (!url || url.protocol !== 'http:' || url.port === '' || url.username || url.password || url.search || url.hash) return none;
  const address = LoopbackAddressSchema.safeParse({ host: url.hostname, port: Number(url.port), path: url.pathname });
  if (!address.success || state === undefined || mode === undefined) return none;
  if (mode === 'form_post') return { kind: 'form', address: address.data, state };
  // What comes back behind a `#` never leaves the browser.
  const response = query.get('response_type');
  if ((mode !== null && mode !== 'query') || (response !== null && response !== 'code')) return none;
  return { kind: 'address', address: address.data, state };
}

/** What `text`, the link a tool wants opened, is; null when GitSpace opens no such link: only `https` pages. */
export function signInLink(text: string): SignInLink | null {
  const url = text.length <= LINK_MAX ? URL.parse(text) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.length > LINK_MAX) return null;
  return { url: url.href, site: url.host, way: wayBack(url.searchParams) };
}

/** What of an address a browser came back to goes to the tool, with the `form` posted there if one was (`denied`: the
 * provider said no), or why it isn't this sign-in's. */
export type SignInAnswer = { readonly path: string; readonly form: string | null; readonly denied: boolean } | { readonly refused: 'unreadable' | 'elsewhere' | 'another' | 'empty' };
/** Checks `text`, the address a browser came back to, against the one the sign-in's link named: the same host, port and
 * path, and the link's `state` when it has one, which is in `form` for a page that posts its answer. */
export function signInAnswer(way: SignInReturn, text: string, form: string | null = null): SignInAnswer {
  const url = text.length <= LINK_MAX ? URL.parse(text.trim()) : null;
  if (!url) return { refused: 'unreadable' };
  const { host, port, path } = way.address;
  if (url.protocol !== 'http:' || url.username || url.password || url.hostname !== host || url.port !== String(port) || url.pathname !== path) return { refused: 'elsewhere' };
  const values = way.kind === 'form' ? new URLSearchParams(form ?? '') : url.searchParams;
  if (values.size === 0) return { refused: 'empty' };
  if (way.state !== null && single(values, 'state') !== way.state) return { refused: 'another' };
  return { path: `${url.pathname}${url.search}`, form: way.kind === 'form' ? form : null, denied: values.has('error') };
}

/** What wants somebody to sign in: a command an agent's call or an approved script runs, by its attempt, or a terminal,
 * by its name and the device that opened it. */
export const SignInSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('command'), attemptId: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal('terminal'), name: z.string().min(1).max(160), deviceId: z.string().min(1).max(256) }),
]);
export type SignInSource = z.infer<typeof SignInSourceSchema>;
/** What a machine tells the account (`runtime.signIn`): `source` wants `url` opened (`program`: the name of the program
 * that asked, as its process says it), or the command ended. */
export const MachineSignInInputSchema = z.discriminatedUnion('event', [
  RuntimeAttachmentLeaseSchema.extend({ event: z.literal('ask'), source: SignInSourceSchema, url: z.string().max(LINK_MAX), program: z.string().min(1).max(60).nullable() }).strict(),
  RuntimeAttachmentLeaseSchema.extend({ event: z.literal('ended'), source: SignInSourceSchema }).strict(),
]);
export type MachineSignInInput = z.infer<typeof MachineSignInInputSchema>;
/** The account's answer: a card stands (`asked`), or why none does; or, for a command that ended, a line for each of its
 * sign-ins, which its agent reads. */
export const MachineSignInReplySchema = z.union([z.strictObject({ asked: z.literal(true) }), z.strictObject({ refused: z.string().min(1).max(500) }), z.strictObject({ ended: z.array(z.string().max(500)).max(50) })]);
export type MachineSignInReply = z.infer<typeof MachineSignInReplySchema>;

/** What the account asks a machine (`MACHINE_SIGN_IN_PATH`): whether the workspace's program still waits at `address`,
 * or, with `path`, to hand it over, with the `form` posted to it if one was. `principalId`: whose command it is. */
export const MachineSignInSchema = z.strictObject({
  projectId: z.string().min(1), workspaceId: z.string().min(1), principalId: z.string().min(1),
  address: LoopbackAddressSchema, path: z.string().startsWith('/').max(LINK_MAX).nullable(), form: z.string().max(SIGN_IN_FORM_MAX).nullable(),
});
export type MachineSignIn = z.infer<typeof MachineSignInSchema>;
/** `waiting`: the program waits; `gone`: nothing does; `elsewhere`: a program that isn't the workspace's could take it,
 * so nothing was sent; `restart`: what runs the command is from before this release; `taken`: sent, and the program
 * answered (`ok`: not with an error); `silent`: sent, without an answer. */
export const MachineSignInOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.enum(['waiting', 'gone', 'elsewhere', 'restart', 'silent']) }),
  z.strictObject({ outcome: z.literal('taken'), ok: z.boolean() }),
]);
export type MachineSignInOutcome = z.infer<typeof MachineSignInOutcomeSchema>;

const id = z.uuid();
/** What the card sends, from its person's signed-in browser: open the page, the address the browser came back to (with
 * the `form` it posted there), or that they won't sign in. */
export const SignInPageRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('open'), id }),
  z.strictObject({ op: z.literal('answer'), id, address: z.string().min(1).max(LINK_MAX), form: z.string().max(SIGN_IN_FORM_MAX).optional() }),
  z.strictObject({ op: z.literal('decline'), id }),
]);
export type SignInPageRequest = z.infer<typeof SignInPageRequestSchema>;
export const SignInPageReplySchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('open'), url: z.url() }),
  z.strictObject({ outcome: z.literal('sent'), ok: z.boolean() }),
  z.strictObject({ outcome: z.literal('declined') }),
]);
export type SignInPageReply = z.infer<typeof SignInPageReplySchema>;
