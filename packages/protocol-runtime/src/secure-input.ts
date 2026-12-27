import { z } from 'zod';

/**
 * Secure input (docs/APERTURE-DESIGN.md §10.1): the agent asks a person for a secret one tab needs, the person types it
 * on GitSpace's secure-input page, and GitSpace fills it into that tab's field. The value never reaches the agent: it
 * hears only that the input was provided (and filled) or declined.
 */

const id = z.string().min(1).max(256);
/** What a request asks for: a password, a one-time code, or other text the field takes. */
export const RuntimeSecureInputKindSchema = z.enum(['password', 'otp', 'text']);
export type RuntimeSecureInputKind = z.infer<typeof RuntimeSecureInputKindSchema>;
/** How long a request stays answerable after the agent asks. */
export const SECURE_INPUT_TTL_MS = 15 * 60_000;
/** A request's id: 32 random bytes, base64url. The page's link carries only this. */
export const SECURE_INPUT_ID = /^[A-Za-z0-9_-]{43}$/u;
/** The secure-input page: `/secure-input/<id>` on the account's origin. */
export const SECURE_INPUT_PAGE = /^\/secure-input\/([A-Za-z0-9_-]{43})$/u;
/** An approved script's prompt page: `/secure-input/<id>/prompt` on the account's origin. */
export const SCRIPT_PROMPT_PAGE = /^\/secure-input\/([A-Za-z0-9_-]{43})\/prompt$/u;
/** The page's API: device-signed POSTs from a signed-in GitSpace browser (`RuntimeSecureInputPageRequestSchema`). */
export const SECURE_INPUT_API_PATH = '/api/secure-input';
/** The longest value a request takes. */
export const SECURE_INPUT_VALUE_MAX = 4096;

/** An origin as a URL's `origin` reads it: scheme, host and port of an http(s) page. */
const OriginSchema = z.string().max(2048).refine(value => {
  const parsed = URL.parse(value);
  return parsed !== null && (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === value;
}, 'An origin is scheme, host and port only, as https://accounts.example.com');

/** The page field a request fills: a CSS selector of the top page, or a ref from observe or a script's view. */
const SelectorSchema = z.string().trim().min(1).max(1024);
const RefSchema = z.string().regex(/^[0-9a-f]+:\d+$/u, 'A ref as observe or view() gave it, such as 3:42');
/** A secret's name as GitSpace stores it: an uppercase environment variable name. */
const SecretNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u, 'A secret name as GitSpace stores it, such as GITHUB_PASSWORD');

/** The tab and field a value goes into: on the user's Chrome (`relay`, chosen by `pairingId` as for the browser tool)
 * or the cloud browser (`headless`); `selector` or `ref` names the field. */
const fillTarget = {
  source: z.enum(['relay', 'headless']).describe('relay: a tab on the user\'s Chrome; headless: a tab of the cloud browser.'),
  pairingId: z.string().uuid().optional().describe('With relay: the Chrome, as for web_browser.'),
  targetId: id.describe('The tab, as web_browser tabs lists it.'),
  origin: OriginSchema.describe('The origin the tab must show when the value is filled, as https://accounts.example.com; a tab elsewhere then is refused.'),
  selector: SelectorSchema.optional().describe('The field, as a CSS selector of the top page. Give selector or ref.'),
  ref: RefSchema.optional().describe('The field, as a ref from observe or a script\'s view. Give selector or ref.'),
};
const ONE_FIELD = { path: ['selector'], message: 'Give exactly one of selector or ref' };

/** ask_secure_input: the agent asks a person for a secret one tab of the workspace's group needs (`fillTarget`). The
 * call posts the request and ends the turn. */
export const RuntimeAskSecureInputArgumentsSchema = z.strictObject({
  ...fillTarget,
  kind: RuntimeSecureInputKindSchema.describe('password, otp (a one-time code) or text.'),
  purpose: z.string().trim().min(1).max(300).describe('What the value is for, in one sentence the person reads, as "Sign in to GitHub as octocat".'),
}).refine(value => (value.selector === undefined) !== (value.ref === undefined), ONE_FIELD);
export type RuntimeAskSecureInputArguments = z.infer<typeof RuntimeAskSecureInputArgumentsSchema>;

/** fill_secret (TEAMS-DESIGN §7, browser autofill): GitSpace fills the stored secret `secret` into a field of one tab
 * of the workspace's group (`fillTarget`), for the person the turn acts as, when the secret's rule fills it by browser
 * autofill on the origin's host. No one is asked: the rule is the consent. The agent never sees the value. */
export const RuntimeFillSecretArgumentsSchema = z.strictObject({
  secret: SecretNameSchema.describe('The secret, by its name in GitSpace, as GITHUB_PASSWORD.'),
  ...fillTarget,
}).refine(value => (value.selector === undefined) !== (value.ref === undefined), ONE_FIELD);
export type RuntimeFillSecretArguments = z.infer<typeof RuntimeFillSecretArgumentsSchema>;

/** What a fill_secret call recorded in the transcript (its result's details): the secret it filled and the origin the
 * tab showed. Never the value. The chat reads it as "Filled GITHUB_PASSWORD on github.com · value not shown". */
export const RuntimeSecretFilledSchema = z.strictObject({ secret: SecretNameSchema, origin: OriginSchema });
export type RuntimeSecretFilled = z.infer<typeof RuntimeSecretFilledSchema>;

/** The field a request fills, as the fill reads it. */
export type RuntimeSecureInputField = { selector: string } | { ref: string };

/**
 * A `secure-input` question: the request as its card, Needs you and an MCP client show it. `requestId` names the
 * account's record of it (`url` is its page); the tab on one of your Chromes (`pairingId`, its name in `browser`) or
 * the cloud browser (`pairingId` null) in the workspace's group, as the account found it when the agent asked;
 * `workspace` the workspace's name; until `expiresAt`. Its answer is a `RuntimeSecureInputAnswer`.
 */
export const RuntimeSecureInputQuestionSchema = z.strictObject({
  requestId: z.string().regex(SECURE_INPUT_ID), url: z.url(),
  source: z.enum(['chrome', 'cloud']), pairingId: z.string().uuid().nullable(), browser: z.string().min(1).max(128),
  groupId: z.string().uuid(), targetId: id, title: z.string().max(500), workspace: z.string().max(256),
  origin: OriginSchema, selector: SelectorSchema.optional(), ref: RefSchema.optional(), kind: RuntimeSecureInputKindSchema, purpose: z.string().max(300),
  expiresAt: z.iso.datetime(), callId: z.string().min(1), askedAt: z.iso.datetime(),
});
export type RuntimeSecureInputQuestion = z.infer<typeof RuntimeSecureInputQuestionSchema>;

/** How a secure-input question ends: the value was filled into the field (`provided`), the person or the fill refused
 * it (`declined`, with why), or nobody answered in time (`expired`). Never the value. */
export const RuntimeSecureInputAnswerSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('provided') }),
  z.strictObject({ outcome: z.literal('declined'), reason: z.string().min(1).max(500) }),
  z.strictObject({ outcome: z.literal('expired') }),
]);
export type RuntimeSecureInputAnswer = z.infer<typeof RuntimeSecureInputAnswerSchema>;
/** The only answer a card, Needs you or an MCP client gives (`answerAsk`): the value itself is typed on the page. */
export const SECURE_INPUT_CHOICES = { decline: 'Decline' } as const;

/** What the page sends: read the request (`view`), fill a typed value (`submit`; `save` seals it in the vault for the
 * origin too; `saveAs` also stores it as the person's own value for that ask of the project, one of the view's `asks`;
 * absent from pages older than it), fill a value saved for the origin (`useSaved`), or decline. A script's prompt page
 * reads its prompt (`promptView`) and sends the person's answer (`answer`), or declines. */
export const RuntimeSecureInputPageRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('view'), id: z.string().regex(SECURE_INPUT_ID) }),
  z.strictObject({ op: z.literal('submit'), id: z.string().regex(SECURE_INPUT_ID), value: z.string().min(1).max(SECURE_INPUT_VALUE_MAX), save: z.boolean(), saveAs: SecretNameSchema.nullable().optional() }),
  z.strictObject({ op: z.literal('useSaved'), id: z.string().regex(SECURE_INPUT_ID), credentialId: z.string().uuid() }),
  z.strictObject({ op: z.literal('decline'), id: z.string().regex(SECURE_INPUT_ID) }),
  z.strictObject({ op: z.literal('promptView'), id: z.string().regex(SECURE_INPUT_ID) }),
  z.strictObject({ op: z.literal('answer'), id: z.string().regex(SECURE_INPUT_ID), value: z.string().min(1).max(SECURE_INPUT_VALUE_MAX) }),
]);
export type RuntimeSecureInputPageRequest = z.infer<typeof RuntimeSecureInputPageRequestSchema>;

/** A request as its page shows it. `state`: `open` takes an answer; `used` was answered on a page already; `expired`
 * passed `expiresAt`; `closed` its question ended another way (declined on its card, the conversation stopped, the
 * person wrote instead). `saved`: values saved in the vault for this origin and kind. `asks`: what the workspace's
 * project asks the signed-in person for whose rule fills it by browser autofill on this origin's host, which a typed
 * value can be saved as (`saveAs`). */
export const RuntimeSecureInputViewSchema = z.strictObject({
  id: z.string().regex(SECURE_INPUT_ID), state: z.enum(['open', 'used', 'expired', 'closed']),
  workspace: z.string().max(256), purpose: z.string().max(300), origin: OriginSchema, kind: RuntimeSecureInputKindSchema,
  source: z.enum(['chrome', 'cloud']), browser: z.string().max(128), title: z.string().max(500), expiresAt: z.iso.datetime(),
  saved: z.array(z.strictObject({ credentialId: z.string().uuid(), savedAt: z.iso.datetime() })).max(20),
  asks: z.array(z.strictObject({ name: SecretNameSchema, description: z.string().max(500) })).max(50),
});
export type RuntimeSecureInputView = z.infer<typeof RuntimeSecureInputViewSchema>;
/** What a submit, useSaved or decline did: filled (`saved` in the vault, and `savedAs` the ask it was stored for, or
 * null), or declined with why. */
export const RuntimeSecureInputOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('provided'), saved: z.boolean(), savedAs: SecretNameSchema.nullable() }),
  z.strictObject({ outcome: z.literal('declined'), reason: z.string().min(1).max(500) }),
]);
export type RuntimeSecureInputOutcome = z.infer<typeof RuntimeSecureInputOutcomeSchema>;

/** What a browser answers a fill: done, or refused with why (the tab is gone, shows another origin, has no such field). */
export const RuntimeSecureFillResultSchema = z.union([z.strictObject({ filled: z.literal(true) }), z.strictObject({ refused: z.string().min(1).max(500) })]);
export type RuntimeSecureFillResult = z.infer<typeof RuntimeSecureFillResultSchema>;

// ── An approved script's prompts (ENVIRONMENT-DESIGN §5) ──

/** What a script's prompt asks for: a one-time code, a password, one of `choices`, or that the person finish on a page
 * (`link`). */
export const RuntimeScriptPromptKindSchema = z.enum(['code', 'password', 'choice', 'link']);
export type RuntimeScriptPromptKind = z.infer<typeof RuntimeScriptPromptKindSchema>;
/** The page a link prompt sends the person to, as the script's command printed it, and the code it shows, if any. */
export const RuntimeScriptPromptLinkSchema = z.strictObject({ url: z.url().max(2048), code: z.string().min(1).max(64).nullable() });
export type RuntimeScriptPromptLink = z.infer<typeof RuntimeScriptPromptLinkSchema>;
/** A prompt as its page shows it: the name the script asks by, its label, its kind, and a choice prompt's choices. */
export const RuntimeScriptPromptShownSchema = z.strictObject({
  name: z.string().min(1).max(128), label: z.string().min(1).max(200), kind: RuntimeScriptPromptKindSchema, choices: z.array(z.string().min(1).max(256)).max(8),
});
/** A prompt's request as the account keeps it in the vault: the run and step it waits in, the script and version, the
 * workspace's name, the machine it runs on (its id and name), the prompt, a link prompt's page, who may answer it
 * (`recipients`, read when it was asked), its page (`url`) and until when. */
export const RuntimeScriptPromptRequestSchema = z.strictObject({
  requestId: z.string().regex(SECURE_INPUT_ID), url: z.url(), runId: z.string().min(1).max(64), step: z.number().int().nonnegative(),
  script: z.string().min(1).max(64), n: z.number().int().positive(), workspace: z.string().max(256), machineId: z.string().min(1), machine: z.string().max(256),
  prompt: RuntimeScriptPromptShownSchema, link: RuntimeScriptPromptLinkSchema.nullable(), recipients: z.array(z.string().min(1)).max(500),
  askedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
export type RuntimeScriptPromptRequest = z.infer<typeof RuntimeScriptPromptRequestSchema>;
/** A prompt as its page shows it (`promptView`). `state` as a secure-input view's; `passkey`: answering takes a
 * `secure-input.answer` step-up (code and password prompts). `unlocks`: the logins the script unlocks for whoever
 * answers. */
export const RuntimeScriptPromptViewSchema = z.strictObject({
  id: z.string().regex(SECURE_INPUT_ID), state: z.enum(['open', 'used', 'expired', 'closed']), workspace: z.string().max(256), script: z.string(), n: z.number().int().positive(),
  machine: z.string().max(256), prompt: RuntimeScriptPromptShownSchema, link: RuntimeScriptPromptLinkSchema.nullable(), passkey: z.boolean(), expiresAt: z.iso.datetime(),
  unlocks: z.array(z.string().min(1).max(128)).max(4).optional(),
});
export type RuntimeScriptPromptView = z.infer<typeof RuntimeScriptPromptViewSchema>;
/** What an answer or decline on a prompt's page did: the answer went to the script (`sent`), or the prompt was declined
 * with why. Never the value. */
export const RuntimeScriptPromptOutcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('sent') }),
  z.strictObject({ outcome: z.literal('declined'), reason: z.string().min(1).max(500) }),
]);
export type RuntimeScriptPromptOutcome = z.infer<typeof RuntimeScriptPromptOutcomeSchema>;
