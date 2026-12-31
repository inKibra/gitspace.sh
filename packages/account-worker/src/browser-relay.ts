import { z } from 'zod';
import { browserApproveRefusal, browserManageRefusal, browserOwnerRefusal, browserPersonDefaultRefusal, browserProjectDefaultRefusal, browserUnpairRefusal, browserUseRefusal, browserVisible, defaultChrome, teamBrowserManager, type BrowserTeam, type BrowserUse, type BrowserViewer, type OwnedChrome } from './browser-owners.js';
import { browserPairingCode, browserUnbase64, RuntimeBrowserTrustSchema, RuntimeAccountBrowserPairingSchema, RuntimeAccountBrowserPairingCodeSchema, RuntimeAccountBrowserRelayStatusSchema, RuntimeAccountBrowserGrantSchema, RuntimeBrowserCaptureSchema, RuntimeSecureFillResultSchema, verifyRuntimeAccountBrowserAuthorization, type RuntimeAccountBrowserAuthorization, type RuntimeAccountBrowserPairing, type RuntimeAccountBrowserRelayStatus, type RuntimeAccountBrowserSignedGrant, type RuntimeBrowserCapture, type RuntimeBrowserConnectedTab, type RuntimeBrowserOwner, type RuntimeBrowserShare, type RuntimeBrowserTrust, type RuntimeProjectBrowserSettings, type RuntimeSecureFillResult } from '@gitspace/protocol-runtime';
// Comments (`browser-comments.ts`): your Chrome's in-page comment tool, and threads changed in a workspace.
import { BROWSER_COMMENT_CROP_BYTES, RuntimeBrowserCommentChromeRequestSchema, type RuntimeBrowserCommentAuthor, type RuntimeBrowserCommentFilter, type RuntimeBrowserCommentThread, type RuntimeBrowserCommentWrite } from '@gitspace/protocol-runtime';
import { COMMENT_CROPS, type CommentScope } from './browser-comments.js';
import { BROWSER_EXTENSION_PROTOCOL, browserExtensionUpdateRequired, RuntimeBrowserCaptureNameSchema, RuntimeBrowserCaptureTracksSchema, RuntimeBrowserExtensionSchema, RuntimeBrowserGroupReportSchema, RuntimeBrowserNameSchema, RuntimeBrowserNoteSchema, RuntimeBrowserPlatformSchema, RuntimeProjectBrowserPreferencesSchema, RuntimeProjectBrowserSettingsSchema, RuntimeAccountBrowserGroupRowSchema, type RuntimeBrowserGroupReport, type RuntimeBrowserPlatform, type RuntimeBrowsersDocumentGroup } from '@gitspace/protocol-runtime';
import { browserOriginMatches } from '@gitspace/protocol-environment';
import { AccountBrowserRuntime, type AccountBrowserTransport } from './browser-runtime.js';
import type { BrowserChannel } from './browser-cdp.js';
import { CdpBrowserShim, serveCdpSocket } from './browser-shim.js';
import { RelayBrowser } from './relay-browser.js';
import { extensionFiles, SCRIPT_TAKEN_REFUSAL } from '@gitspace/browser-extension';
import { captureName, readCapture, writeCapture, type CaptureDrive } from './browser-capture.js';
import { BROWSER_DOWNLOAD, BrowserUploads, browserRequestSigner, type BrowserDownloadUpload, type BrowserRequestFailure, type BrowserSignedRequest, type BrowserUploadDrive, type BrowserUploadStep } from './browser-upload.js';
import type { WorkspaceDrive } from './workspace-drive.js';
import { DownloadList, StepDownloads, type DownloadOutcome, type ScriptDownload, type ScriptDownloads } from './browser-downloads.js';
import { BrowserShareEventSchema, BrowserShareFrameSchema, BrowserShares, closeOpenSocket, equalSecret, type BrowserShareAccount } from './browser-share.js';
import { BrowserWatches, type BrowserWatchHost } from './browser-watch.js';
import { BrowserCaptureShares, type CaptureShareViewer } from './browser-capture-share.js';
import type { RuntimeBrowserCaptureShareComment } from '@gitspace/protocol-runtime';
// Browser powers and Everything (`browser-powers.ts`): approval powers in grants, Everything per workspace and Chrome.
import { BROWSER_EVERYTHING_MS, BROWSER_POWERS_UPDATE, BrowserEverythingRequestSchema, BrowserEverythingSchema, browserEverythingActive, type BrowserEverything, type BrowserEverythingNotice, type BrowserEverythingRequest, type BrowserPower } from '@gitspace/protocol-runtime';
// Adding a tab to a workspace from your Chrome's popup (`browser-workspaces.ts`).
import { BROWSER_WORKSPACE_CHOICES, RuntimeBrowserWorkspaceChromeRequestSchema, type RuntimeBrowserWorkspaceChoice } from '@gitspace/protocol-runtime';

/** The extension's zip. fflate loads on first download, not with the worker: its module builds Huffman tables, about
 * 5 ms of the worker's startup, and Cloudflare rejects a Worker whose startup takes over 1 s of CPU. */
export async function browserRelayArchive(endpoint: string): Promise<Uint8Array> {
  const { zipSync, strToU8 } = await import('fflate');
  return zipSync(Object.fromEntries(Object.entries(extensionFiles(endpoint)).map(([name, content]) => [name, strToU8(content)])));
}
/** `name` is the Chrome's one name, none until you name it (`chromeName`); `note` its one note for agents.
 * `chromeVersion` and `platform` are what its last hello said (the OS from extensions 5.8 and later), `seenAt` when the
 * relay last heard from it, `pairedAt` when you confirmed its fingerprint. `ownerPrincipal`: the person who paired it,
 * or null for a team Chrome (`browser-owners.ts`); pairings stored before Chromes had owners are unpaired by `start`. */
const identity = { pairingId: z.string().uuid(), generation: z.number().int().nonnegative(), trust: RuntimeBrowserTrustSchema, extension: RuntimeBrowserExtensionSchema.nullable().optional(), name: RuntimeBrowserNameSchema.optional(), note: RuntimeBrowserNoteSchema,
  chromeVersion: z.number().int().positive().optional(), platform: RuntimeBrowserPlatformSchema.optional(), seenAt: z.iso.datetime().optional(), pairedAt: z.iso.datetime().optional(), ownerPrincipal: z.string().min(1).nullable() };
const Pairing = z.discriminatedUnion('state', [
  /** `shortCode` redeems the pairing's details once (`redeemPairingCode`), then is null; `misses` counts the wrong codes
   * tried while it was live; `machineId` names the machine that started it (`gitspace browser install`). */
  z.object({ ...identity, state: z.literal('awaiting-key'), code: z.string(), expiresAt: z.iso.datetime(), publicKey: z.null(), shortCode: z.string().nullable().default(null), misses: z.number().int().nonnegative().default(0), machineId: z.string().optional() }),
  z.object({ ...identity, state: z.literal('pending-confirmation'), code: z.null(), expiresAt: z.null(), publicKey: z.string() }),
  z.object({ ...identity, state: z.literal('confirmed'), code: z.null(), expiresAt: z.null(), publicKey: z.string() }),
]);
const Registry = z.object({ pairings: z.array(Pairing) });
const ProjectSettings = z.object({ revision: z.number().int().nonnegative(), defaultPairingId: z.string().uuid().nullable(), approvals: z.array(RuntimeProjectBrowserPreferencesSchema.shape.approvals.element.extend({ generation: z.number().int().nonnegative(), approvalId: z.string().uuid(),
  /** LEGACY: approvals stored before names and notes moved to the pairing carry them. Their pairings predate owners,
   * so `start` unpaired them and these are never read; the project's next write drops them. Remove once every stored
   * approval has been rewritten. */
  name: z.string().optional(), note: z.string().optional() })) });
type StoredPairing = z.infer<typeof Pairing>;
/** A Chrome's name: the one you gave it, else `Chrome <id prefix>`. */
function chromeName(pairing: StoredPairing): string { return pairing.name ?? `Chrome ${pairing.pairingId.slice(0, 8)}`; }
/** The Chromes this release unpaired at its first start (`start`) that the Owners and Admins were not told of yet. */
const UNPAIRED_NOTICE = 'browser.relay.unpaired-notice';
/** A person's default Chrome, one per person in every project: the pairing id of one of their own Chromes, by their
 * principal. No row: they have none. Read through `personDefault`, which drops one whose Chrome is no longer theirs. */
const PERSON_DEFAULT = 'browser.relay.person-default:';
/** Why a relay call a person made from GitSpace was refused or could not be done, as its HTTP route answers it. */
export type BrowserRelayAnswer<T> = { ok: true; value: T } | BrowserRequestFailure;
const Proof = z.object({ pairing: z.literal('client'), pairingId: z.string().uuid(), clientNonce: z.string().regex(/^[a-f0-9]{64}$/), publicKey: z.string().max(128), proof: z.string().max(128), code: z.string().max(256).optional() });
/** A capture you started on your Chrome (its popup or in-page Capture: `tabCapture` video, or frames), announced
 * before its files upload; `end` follows once every file completed, or says why it failed, with the name you gave it
 * while capturing (5.11 and later). */
const CaptureAnnouncement = z.discriminatedUnion('event', [
  z.object({ event: z.literal('start'), captureId: z.string().uuid(), groupId: z.string().uuid(), targetId: z.string().min(1).max(256), track: z.enum(['video', 'frames']), sound: z.boolean(), page: z.object({ url: z.string(), title: z.string() }), startedAt: z.iso.datetime() }),
  z.object({ event: z.literal('end'), captureId: z.string().uuid(), state: z.enum(['saved', 'failed']), reason: z.string().nullable(), endedAt: z.iso.datetime(), tracks: RuntimeBrowserCaptureTracksSchema, name: RuntimeBrowserCaptureNameSchema.optional() }),
]);
const Reply = z.object({ id: z.number().optional(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional(), targetId: z.string().optional(), sessionId: z.string().optional(), method: z.string().optional(), params: z.record(z.string(), z.unknown()).optional(), fenced: z.boolean().optional(), hello: z.boolean().optional(), Browser: z.string().optional(), protocol: z.number().int().nonnegative().optional(), extension: z.string().max(40).optional(), chromeInfo: z.boolean().optional(), controls: z.boolean().optional(), siteLevels: z.boolean().optional(), takeover: z.boolean().optional(),
  /** The OS a 5.8 or later extension says in its hello; one this release does not know is left out, not refused. */
  platform: RuntimeBrowserPlatformSchema.optional().catch(undefined), group: RuntimeBrowserGroupReportSchema.optional(), capture: CaptureAnnouncement.optional(), shareFrame: BrowserShareFrameSchema.optional(), share: BrowserShareEventSchema.optional(),
  /** A hello saying the extension's in-page comment tool takes `comments` notices (5.11 and later). */
  comments: z.boolean().optional(),
  /** A hello saying the extension enforces a grant's `powers` and `everything` and takes `everything` notices (5.11
   * and later); `everything`: you allowed or ended Everything on a group from its popup or in-page toolbar. */
  powers: z.boolean().optional(), everything: BrowserEverythingRequestSchema.optional(),
  /** A hello saying the extension takes `stepEnded` notices (5.11.1 and later). */
  stepEnded: z.boolean().optional(),
  /** A hello saying the extension's popup adds tabs to workspaces (`BROWSER_WORKSPACES_PATH`, 5.12 and later). */
  addTab: z.boolean().optional(),
  /** A hello saying the extension takes `secureFill` (`secure-input.ts`, 5.14 and later). */
  secureInput: z.boolean().optional(),
  /** Replay steps on the extension's saved-capture card: the capture, and the workspace group its tab is in. */
  captureReplay: z.object({ captureId: z.string().uuid(), groupId: z.string().uuid() }).optional(),
  /** A name you gave a saved capture on the extension's saved-capture card, with the workspace group its tab is in. */
  captureName: z.object({ captureId: z.string().uuid(), groupId: z.string().uuid(), name: RuntimeBrowserCaptureNameSchema }).optional() });
/** A capture recording on a Chrome: the workspace it belongs to and the files that finished uploading (name → size). */
const CaptureRow = z.object({ pairingId: z.string().uuid(), projectId: z.string(), workspaceId: z.string(), track: z.enum(['video', 'frames']), capture: RuntimeBrowserCaptureSchema, files: z.record(z.string(), z.number().int().nonnegative()) });
type CaptureRow = z.infer<typeof CaptureRow>;
const CAPTURE = 'browser.relay.capture:';
/** Everything a workspace's agent has on a Chrome (`browser-powers.ts`): `<prefix><pairingId>:<projectId>:<workspaceId>`
 * holds its `BrowserEverything` until it expires or you end it. */
const EVERYTHING = 'browser.relay.everything:';
const CaptureStarted = z.object({ url: z.string(), title: z.string() });
/** What the extension answers the Browser tab's `captureStop` of frames: the frames, and from 5.11 the steps, layout
 * and comments tracks and the name you gave the capture. */
const CaptureStopped = z.object({ count: z.number().int().nonnegative(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative(), tracks: RuntimeBrowserCaptureTracksSchema, name: RuntimeBrowserCaptureNameSchema }).partial();
/** The drive as the relay uses it: capture records, the files your Chrome uploads, and debug files' addresses. */
export type BrowserRelayDrive = CaptureDrive & BrowserUploadDrive & Pick<WorkspaceDrive, 'address'>;
/** Where a workspace's groups are kept for its `gitspace.browsers` document, and its comment threads. */
export type BrowserWorkspaces = { getByName(name: string): {
  browserGroupReported(identity: { projectId: string; workspaceId: string }, group: RuntimeBrowsersDocumentGroup, owner: string | null): Promise<void>;
  browserCommentWrite(identity: { projectId: string; workspaceId: string }, write: RuntimeBrowserCommentWrite, by: RuntimeBrowserCommentAuthor, scope?: CommentScope): Promise<RuntimeBrowserCommentThread>;
  browserComments(identity: { projectId: string; workspaceId: string }, filter: RuntimeBrowserCommentFilter): Promise<RuntimeBrowserCommentThread[]>;
  /** `owner`: whose the Chrome is, who asks; null for a team Chrome, where anybody may have. */
  captureReplayAsked(identity: { projectId: string; workspaceId: string }, request: { captureId: string; pairingId: string; browser: string; owner: string | null }): Promise<void>;
  /** Everything began or ended for the workspace on one of its Chromes: its Browser tab reads it again. */
  browserEverythingChanged(identity: { projectId: string; workspaceId: string }): Promise<void>;
  /** You add a tab to the workspace from a Chrome's popup: the workspace's group on that Chrome, made or renewed. */
  browserTabGroup(identity: { projectId: string; workspaceId: string }, pairingId: string): Promise<string>;
} };
/** The account's projects, whose names `chromeInfo` tells each Chrome, its directory of projects and workspaces, which a
 * Chrome's popup lists to add a tab to (`BROWSER_WORKSPACES_PATH`), and the projects a person sees, which bound a
 * personal Chrome's popup list. */
export type BrowserProjects = { getByName(name: string): {
  list(): Promise<readonly { id: string; name: string }[]>;
  directorySnapshot(): Promise<{ projects: readonly { id: string; name: string; lifecycle: string }[]; workspaces: readonly { id: string; projectId: string; name: string; lifecycle: string; updatedAt: string }[] }>;
  visibleProjects(viewer: BrowserViewer): Promise<readonly { id: string }[]>;
} };
/** Management actions a workspace sends through any Chrome confirmed on the account, online or not: they act on that
 * workspace's shares, and `shareConnect` checks the shared tab's own Chrome. */
const SHARE_MANAGEMENT: Record<string, true> = { shares: true, shareRevoke: true, shareConnect: true };
/** The extension's operation for each control from the Browser tab (`control`); `commentShow` is Show on page. */
const CONTROL_OPERATION: Record<string, 'stopGroup' | 'closeTab' | 'focusTab' | 'takeOver' | 'resume' | 'showComment' | undefined> = { stop: 'stopGroup', closeTab: 'closeTab', focusTab: 'focusTab', takeOver: 'takeOver', resume: 'resume', commentShow: 'showComment' };
/** `informed`: the groups whose project the extension was told (`chromeInfo`), or null for an extension that does not
 * take those notices. `controls`: its hello said it takes Stop, Close tab and Focus in Chrome (`control`). `siteLevels`:
 * its hello said it enforces a grant's `read` sites (from 5.9); an older one never gets a grant with any. `takeover`:
 * its hello said it takes Take over and Resume agent and reports the tabs you hold (from 5.10). `agents`: how many
 * agents act on each of its groups, by group id, as its reports last said (an extension from 5.8 reports them); null
 * until one does. `comments`: its hello said its in-page comment tool takes `comments` notices (from 5.11). `powers`:
 * its hello said it enforces a grant's `powers` and `everything` (from 5.11); an older one never gets a grant with either.
 * `stepEnded`: its hello said it takes `stepEnded` notices (from 5.11.1). `addTab`: its hello said its popup adds tabs
 * to workspaces (from 5.12). `secureInput`: its hello said it takes `secureFill` (from 5.14). */
type Connection = { socket: WebSocket; product: string; sequence: number; pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void; cancelTimer(): void }>; listeners: Map<string, Set<Parameters<BrowserChannel['subscribe']>[0]>>; authorized: Set<string>; informed: Set<string> | null; controls: boolean; siteLevels: boolean; takeover: boolean; comments: boolean; powers: boolean; stepEnded: boolean; addTab: boolean; secureInput: boolean; agents: Map<string, number> | null };
/** Why a grant with sites approved read-only is not sent to an extension before 5.9: it would let agents click and type there. */
const READ_SITES_UPDATE = 'Update the GitSpace extension in this Chrome to 5.9 or later: this version cannot keep agents from clicking or typing on the sites this workspace approved read-only:';
/** Why an extension before 5.12 cannot add a tab to a workspace from its popup. */
const ADD_TAB_UPDATE = 'Update the GitSpace extension in this Chrome to 5.12 or later to add tabs to workspaces';
/** The project lifecycles whose workspaces a Chrome's popup lists. */
const LISTED_PROJECTS: Record<string, true> = { active: true, 'cloud-only': true };
/** A script running on a Chrome (`browser.run`): its authority, the connection it began on, and its CDP connection
 * once the script connects. */
type ScriptRun = { authorization: RuntimeAccountBrowserAuthorization; grant: RuntimeAccountBrowserSignedGrant; pairingId: string; attemptId: string; deadline: number; connection: Connection; browser?: RelayBrowser; socket?: WebSocket };
/** A capture stop waits this long for the extension to finish uploading the frames. */
const CAPTURE_STOP_MS = 120_000;
/** A script's release waits this long for the extension to finish uploading its downloads. */
const RELEASE_MS = 90_000;
const PreviewReply = z.object({ image: z.string().max(600_000).nullable(), reason: z.string().max(256).nullable() });
const NO_CHROME = 'No Chrome is paired with this team. Ask the user to pair one in Settings › Browsers.';
const UNCONFIRMED = 'A Chrome is paired with this team but its fingerprint is not confirmed yet. Ask the user to confirm it in Settings › Browsers.';
const APPROVE_HINT = 'Ask the user to approve one in Settings › Browsers or in this workspace’s Browser tab.';
const USE_HINT = 'Ask that Chrome’s owner to take this workspace’s handle and send the message themselves, or a Lead, Owner or Admin to approve a team Chrome for this project in Settings › Browsers.';
/** Where a script's CDP connection reaches the relay object, from the browser session's sandbox binding only. */
export const BROWSER_SCRIPT_PATH = '/browser-relay/script/';
/** Every Chrome extension socket. Its attachment holds the socket's whole pairing state, so the relay hibernates between frames. */
const BROWSER_SOCKET_TAG = 'browser';
/** An admitted socket must finish pairing, through the extension's hello, within this long. */
const PAIRING_DEADLINE_MS = 5000;
/** What the relay's `ready` offers and its socket attachment records, as of this release; bumped whenever either
 * grows (2: `takeover`; 3: `comments`, `powers`; 4: `addTab`; 5: `secureInput`). A Chrome's socket survives a release,
 * keeping the `ready` an older relay sent and the hello flags it kept, so the relay closes one whose hello was answered
 * by another release, and the extension says hello again on its next connect. */
const BROWSER_SOCKET_RELEASE = 5;
const BrowserSocket = z.object({
  /** The server challenge the pairing proof signs. */
  nonce: z.string(),
  budget: z.string(),
  network: z.string().nullable(),
  /** The identity an admission proof admitted; the pairing proof must name it. */
  admittedPairingId: z.string().uuid().nullable(),
  deadline: z.number(),
  /** Set once the pairing proof is accepted. */
  pairingId: z.string().uuid().optional(),
  /** Set by the extension's hello; until then the socket is a candidate. */
  product: z.string().optional(),
  /** Set by a hello saying the extension takes `chromeInfo` notices. */
  chromeInfo: z.boolean().optional(),
  /** Set by a hello saying the extension takes `stopGroup`, `closeTab` and `focusTab` (`control`). */
  controls: z.boolean().optional(),
  /** Set by a hello saying the extension enforces a grant's `read` sites. */
  siteLevels: z.boolean().optional(),
  /** Set by a hello saying the extension takes `takeOver` and `resume` and reports the tabs you hold. */
  takeover: z.boolean().optional(),
  /** Set by a hello saying the extension's in-page comment tool takes `comments` notices. */
  comments: z.boolean().optional(),
  /** Set by a hello saying the extension enforces a grant's `powers` and `everything`. */
  powers: z.boolean().optional(),
  /** Set by a hello saying the extension takes `stepEnded` notices. */
  stepEnded: z.boolean().optional(),
  /** Set by a hello saying the extension's popup adds tabs to workspaces. */
  addTab: z.boolean().optional(),
  /** Set by a hello saying the extension takes `secureFill`. */
  secureInput: z.boolean().optional(),
  /** The `BROWSER_SOCKET_RELEASE` that answered the hello. */
  release: z.number().int().optional(),
});
type BrowserSocketState = z.infer<typeof BrowserSocket>;
async function fingerprint(publicKey: string) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', browserUnbase64(publicKey)))].map(byte => byte.toString(16).padStart(2, '0')).join(''); }
const AdmissionProof = z.object({ pairingId: z.string().uuid(), generation: z.number().int().nonnegative(), issuedAt: z.number().int(), nonce: z.string().regex(/^[a-f0-9]{64}$/), signature: z.string().max(128) });
const AdmissionWindows = z.object({
  prefixes: z.array(z.object({ prefix: z.string(), start: z.number(), count: z.number() })).max(1024),
  identities: z.array(z.object({ pairingId: z.string(), start: z.number(), nonces: z.array(z.string()).max(8) })).max(32),
});
const RevocationIntent = z.object({ pairingId: z.string().uuid(), groupId: z.string().uuid() });
/** How long a pairing's codes work. */
const PAIRING_CODE_MS = 10 * 60_000;
/** A short pairing code's characters (`browserPairingCode`). */
const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Wrong short codes allowed within one code's lifetime: from one address (/32, /64), from one network (/24, /48),
 * and while a code is live: past that, the code is withdrawn with its pairing. */
const CODE_TRIES = { address: 10, network: 30, live: 10 } as const;
const CodeTries = z.array(z.object({ prefix: z.string(), start: z.number(), count: z.number() })).max(1024);
/** A connected Chrome's messages renew when it was last seen at most this often. */
const SEEN_MS = 10 * 60_000;
/** A cloud browser session says its browser is open when it opens and again at least this often while it is used. */
export const BROWSER_CLOUD_RENEW_MS = 4 * 60_000;
/** A workspace's cloud browser counts as open this long after its session last said so, so a closing notice that never
 * arrived is forgotten. */
const CLOUD_OPEN_MS = 10 * 60_000;
/** Each cloud browser session that said its browser is open, by object name, with when it last said so. */
const CloudSessions = z.record(z.string(), z.number());
/** A random short pairing code, every character equally likely. */
function shortPairingCode(): string {
  let code = '';
  while (code.length < 6) for (const byte of crypto.getRandomValues(new Uint8Array(8))) if (byte < 240 && code.length < 6) code += PAIRING_CODE_ALPHABET.charAt(byte % 30);
  return code;
}
function admissionPrefix(ip: string): { prefix: string; network: string } | null {
  if (z.ipv4().safeParse(ip).success) return { prefix: `${ip}/32`, network: `${ip.split('.').slice(0, 3).join('.')}.0/24` };
  if (!z.ipv6().safeParse(ip).success) return null;
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [left = '', right] = normalized.split('::');
  const first = left ? left.split(':') : [], last = right ? right.split(':') : [];
  const groups = right === undefined ? first : [...first, ...Array<string>(8 - first.length - last.length).fill('0'), ...last];
  return { prefix: `${groups.slice(0, 4).map(group => Number.parseInt(group, 16).toString(16)).join(':')}::/64`, network: `${groups.slice(0, 3).map(group => Number.parseInt(group, 16).toString(16)).join(':')}::/48` };
}
/** Account-owned transport. Each independently confirmed Chrome owns its connection. */
export class AccountBrowserRelay implements AccountBrowserTransport {
  /** Request state for each ready Chrome, rebuilt from its socket after the relay wakes from hibernation. */
  private readonly connections = new Map<string, Connection>();
  /** Sockets whose single pairing proof is being verified. */
  private readonly verifying = new WeakSet<WebSocket>();
  /** Scripts running on a Chrome, by token: each lives in memory until its run ends, its deadline passes or its Chrome
   * disconnects. */
  private readonly scripts = new Map<string, ScriptRun>();
  /** Scripts the extension stopped because you took one of their tabs over (docs/APERTURE-DESIGN.md §7.2), by token,
   * until the browser session ends them (`scriptEnd`), which reports why. */
  private readonly takenScripts = new Set<string>();
  /** Each script run's downloads, by token, from its begin until the browser session ends it (`scriptEnd`); a run
   * whose end never came goes at the next begin after its deadline and release. */
  private readonly runDownloads = new Map<string, { attemptId: string; deadline: number; list: DownloadList }>();
  /** Downloads single steps started on a Chrome, until a step of their workspace on that Chrome lists them. */
  private readonly stepDownloads: StepDownloads;
  /** Single steps on a Chrome by attempt, while their authority lasts: a download one starts uploads under it. */
  private readonly steps = new Map<string, { pairingId: string; groupId: string; deadline: number }>();
  /** When this object last heard from each Chrome, so its messages renew `seenAt` only now and then (`seen`). */
  private readonly heardAt = new Map<string, number>();
  private readonly runtime: AccountBrowserRuntime;
  private readonly uploads: BrowserUploads;
  private readonly shareLinks: BrowserShares;
  /** The Watch dialog's sockets on this Chrome's tabs (owner watch, `browser-watch.ts`). */
  private readonly watches: BrowserWatches;
  /** Capture share links (`browser-capture-share.ts`): saved captures played from the drive, no Chrome needed. */
  private readonly captureShares: BrowserCaptureShares;
  /** `drive` opens a workspace's drive, for capture records, comment crops and the files your Chrome uploads; `account`
   * names the account to share links' viewers; `schedule` re-arms the host's alarm when a share deadline changes;
   * `viewerActive` says whether someone watching a tab may go on; `team` names the people who own Chromes and tells
   * the Owners and Admins of the Chromes `start` unpaired. */
  constructor(private readonly ctx: DurableObjectState, private readonly env: { ACCOUNT_ID: string; SPACE_AUTHORITY: BrowserWorkspaces; USER_PROJECTS: BrowserProjects }, private readonly drive: (identity: { projectId: string; workspaceId: string }) => BrowserRelayDrive, private readonly account: BrowserShareAccount, schedule: () => Promise<void>, viewerActive: BrowserWatchHost['viewerActive'], private readonly team: BrowserTeam) {
    // `drive`: debug files of your Chrome's tabs (`browser-powers.ts`); `downloads`: what a single step's result lists.
    this.stepDownloads = new StepDownloads(ctx.storage, BROWSER_DOWNLOAD);
    this.runtime = new AccountBrowserRuntime({ storage: ctx.storage, relay: this, drive, downloads: async scope => scope.placement.kind === 'account-relay' ? this.stepDownloads.report(`${scope.projectId}:${scope.workspaceId}:${scope.placement.pairingId}`) : [] });
    this.uploads = new BrowserUploads(ctx.storage, {
      pairing: pairingId => this.signingKey(pairingId),
      group: async (pairingId, groupId) => {
        const stored = await ctx.storage.get(`browser.account.group:${groupId}`);
        if (!stored || await ctx.storage.get(`browser.account.revoked:${groupId}`)) return undefined;
        const group = RuntimeAccountBrowserGroupRowSchema.parse(stored);
        return group.placement.kind === 'account-relay' && group.placement.pairingId === pairingId ? { projectId: group.projectId, workspaceId: group.workspaceId } : undefined;
      },
      attempt: (pairingId, groupId, attemptId) => {
        const step = this.steps.get(attemptId);
        if (step && step.pairingId === pairingId && step.groupId === groupId && step.deadline > Date.now()) return true;
        return [...this.scripts.keys()].some(token => { const run = this.liveScript(token); return run?.pairingId === pairingId && run.attemptId === attemptId && run.grant.body.groupId === groupId; });
      },
      capture: async (pairingId, groupId, captureId) => {
        const stored = await ctx.storage.get(`${CAPTURE}${captureId}`);
        const row = stored ? CaptureRow.parse(stored) : undefined;
        return row?.pairingId === pairingId && row.capture.target?.groupId === groupId;
      },
      captured: async (captureId, file, size) => {
        const stored = await ctx.storage.get(`${CAPTURE}${captureId}`);
        if (stored) { const row = CaptureRow.parse(stored); await ctx.storage.put(`${CAPTURE}${captureId}`, { ...row, files: { ...row.files, [file]: size } } satisfies CaptureRow); }
      },
      download: (upload, outcome) => this.downloadChanged(upload, outcome),
    }, drive);
    this.shareLinks = new BrowserShares(ctx, {
      pairing: async pairingId => {
        const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
        return pairing?.state === 'confirmed' ? { name: chromeName(pairing), generation: pairing.generation, protocol: pairing.extension?.protocol ?? 0 } : undefined;
      },
      owner: pairingId => this.ownerOf(pairingId),
      online: pairingId => !!this.connection(pairingId),
      request: async (pairingId, command) => this.request(pairingId, command),
      notify: (pairingId, message) => { this.connection(pairingId)?.socket.send(JSON.stringify(message)); },
      group: groupId => this.liveGroup(groupId),
      approved: async (projectId, pairingId) => {
        const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
        if (!pairing) throw new Error('The shared tab’s Chrome is no longer paired with this team');
        await this.approved(projectId, pairingId, pairing.generation);
      },
      comment: async (workspace, write, by, scope) => {
        const thread = await env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspace.workspaceId}`).browserCommentWrite(workspace, write, by, scope);
        await this.commentChanged(workspace, thread);
        return thread;
      },
      drive,
      schedule,
    }, account);
    // Owner watch: frames through the extension's share screencast, input as `remoteInput`.
    this.watches = new BrowserWatches(ctx, {
      online: pairingId => !!this.connection(pairingId),
      protocol: async pairingId => (await this.registry()).pairings.find(item => item.pairingId === pairingId)?.extension?.protocol ?? 0,
      request: async (pairingId, command) => this.request(pairingId, command),
      group: groupId => this.liveGroup(groupId),
      viewerActive,
    });
    // Capture share links: the recording is read from its workspace's drive; comments go to its threads.
    this.captureShares = new BrowserCaptureShares(ctx.storage, {
      capture: (workspace, captureId) => readCapture(drive(workspace), captureId),
      threads: (workspace, filter) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspace.workspaceId}`).browserComments(workspace, filter),
      write: async (workspace, write, by, scope) => {
        const thread = await env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspace.workspaceId}`).browserCommentWrite(workspace, write, by, scope);
        await this.commentChanged(workspace, thread);
        return thread;
      },
      group: async (pairingId, groupId) => {
        const group = await this.liveGroup(groupId);
        return group?.pairingId === pairingId ? { projectId: group.projectId, workspaceId: group.workspaceId } : undefined;
      },
      chrome: async pairingId => {
        const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
        return pairing ? chromeName(pairing) : undefined;
      },
      owner: pairingId => this.ownerOf(pairingId),
      schedule,
    }, account);
  }
  /** Whether the host's socket is a Chrome extension socket, a share viewer's or an owner watch's. */
  owns(socket: WebSocket) { return this.ctx.getTags(socket).includes(BROWSER_SOCKET_TAG) || this.shareLinks.owns(socket) || this.watches.owns(socket); }
  /** A confirmed pairing's key, for the requests its extension signs. */
  private async signingKey(pairingId: string) {
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    return pairing?.state === 'confirmed' ? { generation: pairing.generation, publicKey: pairing.publicKey } : undefined;
  }
  private sockets() {
    const open: { socket: WebSocket; state: BrowserSocketState }[] = [];
    for (const socket of this.ctx.getWebSockets(BROWSER_SOCKET_TAG)) {
      const state = BrowserSocket.safeParse(socket.deserializeAttachment());
      if (socket.readyState === 1 && state.success) open.push({ socket, state: state.data });
    }
    return open;
  }
  /** Sockets still pairing. One past its deadline is closed here, so it neither waits on a timer nor holds a budget. */
  private candidates() {
    return this.sockets().filter(({ socket, state }) => {
      if (state.product) return false;
      if (state.deadline > Date.now()) return true;
      socket.close(1008, 'Pairing timed out');
      return false;
    });
  }
  /** The socket bound to a pairing, ready or still saying hello. */
  private bound(pairingId: string) { return this.sockets().find(({ state }) => state.pairingId === pairingId); }
  /** The ready Chrome for a pairing. One whose hello an older release answered is closed, to say hello again. */
  private connection(pairingId: string): Connection | undefined {
    const bound = this.bound(pairingId), product = bound?.state.product;
    if (!bound || !product) return undefined;
    if (bound.state.release !== BROWSER_SOCKET_RELEASE) { bound.socket.close(1012, 'GitSpace was updated: connect again'); return undefined; }
    const cached = this.connections.get(pairingId);
    if (cached?.socket === bound.socket) { cached.product = product; return cached; }
    if (cached) this.disconnect(pairingId);
    // Request ids continue past any reply still in flight from before the relay hibernated.
    const connection: Connection = { socket: bound.socket, product, sequence: Date.now(), pending: new Map(), listeners: new Map(), authorized: new Set(), informed: bound.state.chromeInfo ? new Set() : null, controls: bound.state.controls === true, siteLevels: bound.state.siteLevels === true, takeover: bound.state.takeover === true, comments: bound.state.comments === true, powers: bound.state.powers === true, stepEnded: bound.state.stepEnded === true, addTab: bound.state.addTab === true, secureInput: bound.state.secureInput === true, agents: null };
    this.connections.set(pairingId, connection);
    return connection;
  }
  private async registry() { return Registry.parse(await this.ctx.storage.get('browser.relay.pairings') ?? { pairings: [] }); }
  /** A project's stored approvals and default. A project's default is a team Chrome: a stored default naming a
   * person's Chrome is moved when it is read, becoming its owner's default when they have none, and the project is left
   * with no default (its revision bumped, as `unpair` does). */
  private async projectPreferences(projectId: string) {
    const key = `browser.relay.project:${projectId}`;
    const stored = ProjectSettings.parse(await this.ctx.storage.get(key) ?? { revision: 0, defaultPairingId: null, approvals: [] });
    const pairingId = stored.defaultPairingId;
    if (pairingId === null) return stored;
    const owner = (await this.registry()).pairings.find(pairing => pairing.pairingId === pairingId)?.ownerPrincipal ?? null;
    if (owner === null) return stored;
    const moved = { ...stored, revision: stored.revision + 1, defaultPairingId: null };
    await this.ctx.storage.transaction(async tx => {
      if (await tx.get(`${PERSON_DEFAULT}${owner}`) === undefined) await tx.put(`${PERSON_DEFAULT}${owner}`, pairingId);
      await tx.put(key, moved);
    });
    return moved;
  }
  /** The default Chrome of person `principalId` among `pairings`: a confirmed Chrome of their own, else null. */
  private async personDefault(principalId: string | null, pairings: readonly StoredPairing[]): Promise<string | null> {
    if (principalId === null) return null;
    const stored = z.string().uuid().optional().parse(await this.ctx.storage.get(`${PERSON_DEFAULT}${principalId}`));
    return stored !== undefined && pairings.some(pairing => pairing.pairingId === stored && pairing.state === 'confirmed' && pairing.ownerPrincipal === principalId) ? stored : null;
  }
  /** Whose each of `pairings` is, as the ownership rules read a Chrome (`browser-owners.ts`) and as GitSpace shows it,
   * and whether a principal is a bot. The team's people are read only when one of them is a person's. */
  private async owners(pairings: readonly StoredPairing[]) {
    const people = pairings.some(pairing => pairing.ownerPrincipal !== null) ? await this.team.people() : [];
    const byId = new Map(people.map(person => [person.principalId, person]));
    const ownerName = (pairing: StoredPairing) => pairing.ownerPrincipal === null ? 'the team' : byId.get(pairing.ownerPrincipal)?.name.slice(0, 128) || 'Someone';
    return {
      chrome: (pairing: StoredPairing): OwnedChrome => ({ owner: pairing.ownerPrincipal, ownerName: ownerName(pairing), name: chromeName(pairing) }),
      owner: (pairing: StoredPairing): RuntimeBrowserOwner => pairing.ownerPrincipal === null ? null : { principalId: pairing.ownerPrincipal, name: ownerName(pairing) },
      bot: (principalId: string | null) => principalId !== null && byId.get(principalId)?.bot === true,
    };
  }
  /** At each start of the relay: the pairings stored before Chromes had owners (no `ownerPrincipal`) are unpaired, once,
   * since no one can say whose each was; each Chrome's person pairs it again. How many confirmed Chromes went waits in
   * `UNPAIRED_NOTICE` until the Owners and Admins are told (`tellUnpaired`), tried again at the next start if telling
   * them fails. Everything else the relay keeps stays. */
  async start() {
    const stored = z.object({ pairings: z.array(z.unknown()) }).safeParse(await this.ctx.storage.get('browser.relay.pairings'));
    const kept: StoredPairing[] = [], unpaired: string[] = [];
    let confirmed = 0;
    for (const item of stored.success ? stored.data.pairings : []) {
      const pairing = Pairing.safeParse(item);
      if (pairing.success) { kept.push(pairing.data); continue; }
      const legacy = z.object({ pairingId: z.string(), state: z.string() }).parse(item);
      unpaired.push(legacy.pairingId);
      if (legacy.state === 'confirmed') confirmed++;
    }
    if (unpaired.length) {
      const told = z.number().int().nonnegative().optional().parse(await this.ctx.storage.get(UNPAIRED_NOTICE)) ?? 0;
      await this.ctx.storage.transaction(async tx => {
        await tx.put('browser.relay.pairings', { pairings: kept });
        if (confirmed) await tx.put(UNPAIRED_NOTICE, told + confirmed);
      });
      for (const pairingId of unpaired) {
        this.bound(pairingId)?.socket.close(1008, 'GitSpace unpaired this Chrome: pair it again');
        this.disconnect(pairingId);
        await this.shareLinks.endPairing(pairingId);
        this.watches.endPairing(pairingId);
      }
    }
    if (await this.ctx.storage.get(UNPAIRED_NOTICE) !== undefined) this.ctx.waitUntil(this.tellUnpaired());
  }
  /** Tells the Owners and Admins how many Chromes `start` unpaired, once. */
  private async tellUnpaired() {
    try {
      await this.team.chromesUnpaired(z.number().int().positive().parse(await this.ctx.storage.get(UNPAIRED_NOTICE)));
      await this.ctx.storage.delete(UNPAIRED_NOTICE);
    } catch (error) { console.warn(JSON.stringify({ event: 'browser_unpaired_notice_failed', error: String(error) })); }
  }
  /** A Chrome as refusals name it, so the agent can pass its `pairingId` or tell the user which Chrome to open. */
  private describe(pairing: StoredPairing) { return `"${chromeName(pairing)}" (${pairing.pairingId}, ${this.connection(pairing.pairingId) ? 'online' : 'offline'})`; }
  /** Who comments and captures made at a Chrome are by: its owner, by principal and name; a team Chrome names itself. */
  private async person(pairing: StoredPairing): Promise<{ principalId?: string; name: string }> {
    const owner = (await this.owners([pairing])).owner(pairing);
    return owner ? { principalId: owner.principalId, name: owner.name } : { name: chromeName(pairing) };
  }
  /** A project's Chromes as a workspace's agents and its Browser tab see them for `use` (`browser-owners.ts`): the
   * team's, those of the people `use` names, and others' this project approved, each with why `use` cannot use it now,
   * and the default Chrome of the person `use` acts as. */
  async projectSettings(projectId: string, use: BrowserUse) {
    const [preferences, registry] = await Promise.all([this.projectPreferences(projectId), this.registry()]);
    const confirmed = registry.pairings.filter(pairing => pairing.state === 'confirmed'), owners = await this.owners(confirmed), bot = owners.bot(use.actor);
    const seen = confirmed.filter(pairing => pairing.ownerPrincipal === null || pairing.ownerPrincipal === use.actor || use.holders.includes(pairing.ownerPrincipal) || preferences.approvals.some(item => item.pairingId === pairing.pairingId && item.generation === pairing.generation));
    return this.settings(projectId, preferences, seen, await this.personDefault(use.actor, seen), pairing => ({ owner: owners.owner(pairing), yours: false, canApprove: false, unavailable: browserUseRefusal(owners.chrome(pairing), use, bot) }));
  }
  /** A project's Chromes as `viewer` sees them in Settings › Browsers (`browserVisible`), each with whether they change
   * its approval and powers here, and `viewer`'s own default Chrome; `projectManager`: they are one of the project's
   * Leads, an Owner or an Admin. */
  async projectSettingsFor(projectId: string, viewer: BrowserViewer, projectManager: boolean) {
    const [preferences, registry] = await Promise.all([this.projectPreferences(projectId), this.registry()]);
    const seen = registry.pairings.filter(pairing => pairing.state === 'confirmed' && browserVisible({ owner: pairing.ownerPrincipal }, viewer)), owners = await this.owners(seen);
    return this.settings(projectId, preferences, seen, await this.personDefault(viewer.principalId, seen), pairing => ({ owner: owners.owner(pairing), yours: pairing.ownerPrincipal === viewer.principalId, canApprove: browserApproveRefusal(owners.chrome(pairing), viewer, projectManager) === null, unavailable: null }));
  }
  /** A project's settings over the confirmed `pairings` a reader sees, with the reader's person default
   * (`personDefault`). A project default whose Chrome was forgotten, re-paired or reset, or is not one they see, is no
   * default for them. */
  private settings(projectId: string, preferences: z.infer<typeof ProjectSettings>, pairings: StoredPairing[], personDefaultPairingId: string | null, reader: (pairing: StoredPairing) => Pick<RuntimeProjectBrowserSettings['browsers'][number], 'owner' | 'yours' | 'canApprove' | 'unavailable'>) {
    const approval = (pairing: StoredPairing) => preferences.approvals.find(item => item.pairingId === pairing.pairingId && item.generation === pairing.generation);
    const defaultPairingId = pairings.some(pairing => pairing.pairingId === preferences.defaultPairingId && approval(pairing)) ? preferences.defaultPairingId : null;
    return RuntimeProjectBrowserSettingsSchema.parse({ projectId, revision: preferences.revision, defaultPairingId, personDefaultPairingId, browsers: pairings.map(pairing => {
      const approved = approval(pairing), connection = this.connection(pairing.pairingId);
      return { pairingId: pairing.pairingId, generation: pairing.generation, name: chromeName(pairing), note: pairing.note, connected: !!connection, approved: !!approved, takeover: connection?.takeover === true, powers: approved?.powers ?? [], powersSupported: connection?.powers === true, secureInput: connection?.secureInput === true, ...reader(pairing) };
    }) });
  }
  /** `viewer` makes one of their own Chromes their default (`browserPersonDefaultRefusal`), or with null has none. It is
   * theirs in every project; a call uses it only where it is approved and available (`placement`). */
  async setPersonDefault(viewer: BrowserViewer, pairingId: string | null): Promise<BrowserRelayAnswer<RuntimeAccountBrowserRelayStatus>> {
    const key = `${PERSON_DEFAULT}${viewer.principalId}`;
    if (pairingId === null) await this.ctx.storage.delete(key);
    else {
      const refused = await this.refusal(viewer, pairingId, browserPersonDefaultRefusal);
      if (refused) return refused;
      const set = await this.ctx.blockConcurrencyWhile(async () => {
        const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
        if (pairing?.state !== 'confirmed' || pairing.ownerPrincipal !== viewer.principalId) return false;
        await this.ctx.storage.put(key, pairingId);
        return true;
      });
      if (!set) return { ok: false, status: 409, code: 'PERSON_DEFAULT_REJECTED', message: 'Only a paired Chrome of yours whose fingerprint you confirmed can be your default' };
    }
    return { ok: true, value: await this.status(viewer) };
  }
  /** `viewer` changes a project's approvals, their powers and its default, as `projectSettingsFor` showed them: each
   * approval they add, remove or give other powers takes `browserApproveRefusal` (a personal Chrome's owner alone; a team
   * Chrome's project Leads, Owners and Admins), and approvals of Chromes they don't see stay. A new default takes the
   * right to approve both it and the one it replaces; a default they don't see stays. `value` is parsed here: an
   * approval without `powers` gives none. */
  async setProjectSettings(projectId: string, expectedRevision: number, value: z.input<typeof RuntimeProjectBrowserPreferencesSchema>, viewer: BrowserViewer, projectManager: boolean): Promise<BrowserRelayAnswer<RuntimeProjectBrowserSettings>> {
    const preferences = RuntimeProjectBrowserPreferencesSchema.parse(value);
    const ended: string[] = [];
    const owners = await this.owners((await this.registry()).pairings);
    const failure = await this.ctx.blockConcurrencyWhile(async (): Promise<BrowserRequestFailure | null> => {
      const current = await this.projectPreferences(projectId);
      if (current.revision !== expectedRevision) return { ok: false, status: 409, code: 'PROJECT_BROWSER_UPDATE_REJECTED', message: 'Project Chrome settings revision conflict' };
      const pairings = (await this.registry()).pairings, confirmed = pairings.filter(pairing => pairing.state === 'confirmed');
      const paired = (item: { pairingId: string; generation: number }) => confirmed.find(pairing => pairing.pairingId === item.pairingId && pairing.generation === item.generation);
      const seen = (pairingId: string | null) => confirmed.find(pairing => pairing.pairingId === pairingId && browserVisible({ owner: pairing.ownerPrincipal }, viewer));
      const refused = (pairing: StoredPairing): BrowserRequestFailure | null => {
        const why = browserApproveRefusal(owners.chrome(pairing), viewer, projectManager);
        return why === null ? null : { ok: false, status: 403, code: 'BROWSER_APPROVAL_FORBIDDEN', message: why };
      };
      // Approvals of Chromes the viewer does not see stay; those of Chromes forgotten, re-paired or reset go.
      const approvals = current.approvals.filter(prior => { const pairing = paired(prior); return pairing !== undefined && !browserVisible({ owner: pairing.ownerPrincipal }, viewer); });
      for (const approval of preferences.approvals) {
        // A Chrome the viewer doesn't see is unknown to them, as `refusal` answers; one they see waits on its fingerprint.
        if (!pairings.some(pairing => pairing.pairingId === approval.pairingId && browserVisible({ owner: pairing.ownerPrincipal }, viewer))) return { ok: false, status: 404, code: 'PAIRING_NOT_FOUND', message: 'Unknown browser pairing' };
        const pairing = seen(approval.pairingId);
        if (!pairing) return { ok: false, status: 409, code: 'PROJECT_BROWSER_UPDATE_REJECTED', message: 'Browser fingerprint confirmation required' };
        const prior = current.approvals.find(item => item.pairingId === approval.pairingId && item.generation === pairing.generation);
        if (!prior || prior.powers.toSorted().join() !== approval.powers.toSorted().join()) { const refusal = refused(pairing); if (refusal) return refusal; }
        approvals.push({ pairingId: approval.pairingId, generation: pairing.generation, approvalId: prior?.approvalId ?? crypto.randomUUID(), powers: approval.powers });
      }
      const removed = current.approvals.filter(prior => !approvals.some(next => next.pairingId === prior.pairingId && next.generation === prior.generation));
      for (const prior of removed) { const pairing = paired(prior); const refusal = pairing ? refused(pairing) : null; if (refusal) return refusal; }
      // The default as the viewer saw it; a change takes the right to approve both Chromes, and a team Chrome.
      const currentDefault = current.approvals.some(item => item.pairingId === current.defaultPairingId && paired(item)) ? current.defaultPairingId : null;
      const shownDefault = seen(currentDefault) ? currentDefault : null;
      let defaultPairingId = currentDefault;
      if (preferences.defaultPairingId !== shownDefault) {
        const asked = seen(preferences.defaultPairingId);
        const personal = asked ? browserProjectDefaultRefusal(owners.chrome(asked)) : null;
        if (personal !== null) return { ok: false, status: 409, code: 'PROJECT_BROWSER_UPDATE_REJECTED', message: personal };
        const replaced = confirmed.find(pairing => pairing.pairingId === currentDefault);
        const kept = replaced ? refused(replaced) : null;
        // A default the viewer doesn't see stays as it is; one they see but may not change refuses the write.
        if (kept && shownDefault !== null) return kept;
        if (!kept) {
          const next = seen(preferences.defaultPairingId);
          const refusal = next ? refused(next) : null;
          if (refusal) return refusal;
          defaultPairingId = preferences.defaultPairingId;
        }
      }
      await this.ctx.storage.transaction(async tx => {
        await tx.put(`browser.relay.project:${projectId}`, { revision: current.revision + 1, defaultPairingId, approvals });
        // Everything ends with the project's approval of its Chrome.
        for (const item of removed) for (const key of (await tx.list({ prefix: `${EVERYTHING}${item.pairingId}:${projectId}:` })).keys()) await tx.delete(key);
        if (removed.length) for (const stored of (await tx.list({ prefix: 'browser.account.group:' })).values()) {
          const group = RuntimeAccountBrowserGroupRowSchema.parse(stored), placement = group.placement;
          if (group.projectId === projectId && placement.kind === 'account-relay' && removed.some(item => item.pairingId === placement.pairingId)) {
            await tx.put(`browser.account.revoked:${group.groupId}`, true);
            ended.push(group.groupId);
            await tx.put(`browser.relay.revoke:${placement.pairingId}:${group.groupId}`, { pairingId: placement.pairingId, groupId: group.groupId });
          }
        }
      });
      return null;
    });
    if (failure) return failure;
    for (const groupId of ended) { await this.shareLinks.endGroup(groupId); this.watches.endGroup(groupId); }
    await this.retryRevocations();
    // Approvals changed: each Chrome that takes them hears its approving projects again.
    for (const pairing of (await this.registry()).pairings) this.ctx.waitUntil(this.inform(pairing.pairingId));
    return { ok: true, value: await this.projectSettingsFor(projectId, viewer, projectManager) };
  }
  private async approved(projectId: string, pairingId: string, generation: number) {
    const approval = (await this.projectPreferences(projectId)).approvals.find(item => item.pairingId === pairingId && item.generation === generation);
    if (approval) return approval;
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    throw new Error(`${pairing ? this.describe(pairing) : `Chrome ${pairingId}`} is not approved for this project. ${APPROVE_HINT}`);
  }
  /** Why a Chrome the project approved cannot take the call now. */
  private offline(pairing: StoredPairing, others: StoredPairing[]) {
    const alternatives = others.filter(other => other.pairingId !== pairing.pairingId);
    const why = pairing.extension?.updateRequired ? 'its GitSpace extension is too old to connect. Ask the user to update the extension in that Chrome' : 'its GitSpace extension is not connected. Ask the user to open that Chrome';
    return new Error(`"${chromeName(pairing)}" (${pairing.pairingId}) is approved but offline: ${why}${alternatives.length ? `, or pass another approved pairingId: ${alternatives.map(other => this.describe(other)).join(', ')}` : ''}.`);
  }
  private async dispatchApproval(authorization: RuntimeAccountBrowserAuthorization) {
    const { scope, command } = authorization.body, placement = scope.placement;
    if (placement.kind !== 'account-relay') throw new Error('Account relay placement required');
    const approval = await this.approved(scope.projectId, placement.pairingId, placement.generation);
    if (placement.approvalId !== approval.approvalId) throw new Error('Project Chrome approval changed; previous browser authority is revoked');
    const groupId = command.type === 'execute' ? command.grant.body.groupId : command.groupId;
    if (groupId && await this.ctx.storage.get(`browser.account.revoked:${groupId}`)) throw new Error('Browser group revoked');
    // A grant's powers are the approval's, and its Everything the one you allowed, until you end it or it expires.
    if (command.type === 'execute') {
      const grant = command.grant.body;
      const removed = (grant.powers ?? []).filter(power => !approval.powers.includes(power));
      if (removed.length) throw new Error(`Browser powers changed: ${removed.join(', ')} is no longer turned on for this Chrome in this project; call again`);
      if (browserEverythingActive(grant, Date.now()) && (await this.everythingOn(placement.pairingId, scope.projectId, scope.workspaceId))?.expiresAt !== grant.everything?.expiresAt) throw new Error('Everything ended for this workspace on this Chrome; call again');
    }
    return approval;
  }
  /** Starts pairing a Chrome for `owner` (a person's principal; null: the team's, which the caller checked an Owner or
   * Admin asked for): its short single-use code, which the extension redeems for the pairing's details. A bot pairs
   * none. One a machine starts (`machineId`) replaces that machine's pairing still waiting for its Chrome. */
  async pair(trust: RuntimeBrowserTrust, owner: string | null, machineId?: string) {
    if (trust.accountId !== this.env.ACCOUNT_ID) throw new Error('Browser pairing team mismatch');
    if (owner !== null && (await this.team.people()).some(person => person.principalId === owner && person.bot)) throw new Error('A bot can’t pair a Chrome: a person pairs their own, or an Owner or Admin pairs one as the team’s');
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry();
      registry.pairings = registry.pairings.filter(item => item.state !== 'awaiting-key' || (Date.parse(item.expiresAt) > Date.now() && (machineId === undefined || item.machineId !== machineId)));
      if (registry.pairings.length >= 32) return null;
      const live = new Set(registry.pairings.flatMap(item => item.state === 'awaiting-key' && item.shortCode ? [item.shortCode] : []));
      let shortCode = shortPairingCode();
      while (live.has(shortCode)) shortCode = shortPairingCode();
      const pairing = Pairing.parse({ pairingId: crypto.randomUUID(), generation: 1, state: 'awaiting-key', code: crypto.randomUUID() + crypto.randomUUID(), expiresAt: new Date(Date.now() + PAIRING_CODE_MS).toISOString(), publicKey: null, trust, note: '', shortCode, misses: 0, machineId, ownerPrincipal: owner });
      registry.pairings.push(pairing); await this.ctx.storage.put('browser.relay.pairings', registry);
      return RuntimeAccountBrowserPairingCodeSchema.parse({ pairingId: pairing.pairingId, code: shortCode, expiresAt: pairing.expiresAt });
    });
    if (!result) throw new Error('Browser pairing capacity reached');
    return result;
  }
  /** The pairing details a short code stands for (public: the extension asks with the code you typed), once. A wrong
   * code counts against the caller's address and network and against every live code; a code tried wrongly
   * `CODE_TRIES.live` times is withdrawn with its pairing. Codes compare in constant time. Text that cannot be a code
   * matches none, so it is refused without counting. */
  async redeemPairingCode(text: string, ip: string, endpoint: string): Promise<{ ok: true; value: RuntimeAccountBrowserPairing } | BrowserRequestFailure> {
    const address = admissionPrefix(ip);
    if (!address) return { ok: false, status: 403, code: 'CLIENT_ADDRESS_REQUIRED', message: 'Client address required' };
    const code = browserPairingCode(text);
    if (!code) return { ok: false, status: 400, code: 'PAIRING_CODE_INVALID', message: 'A pairing code is six letters and digits, like K7P-2QX.' };
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now(), registry = await this.registry();
      const tries = (CodeTries.optional().parse(await this.ctx.storage.get('browser.relay.code-tries')) ?? []).filter(window => now - window.start < PAIRING_CODE_MS);
      const limits = [{ prefix: address.prefix, limit: CODE_TRIES.address }, { prefix: address.network, limit: CODE_TRIES.network }];
      if (limits.some(item => (tries.find(window => window.prefix === item.prefix)?.count ?? 0) >= item.limit)) return { ok: false, status: 429, code: 'PAIRING_CODE_LIMITED', message: 'Too many wrong pairing codes from here. Try again in a few minutes.' };
      let found: Extract<StoredPairing, { state: 'awaiting-key' }> | undefined;
      for (const pairing of registry.pairings) if (pairing.state === 'awaiting-key' && pairing.shortCode && Date.parse(pairing.expiresAt) > now && equalSecret(pairing.shortCode, code)) found = pairing;
      if (found) {
        found.shortCode = null;
        await this.ctx.storage.put('browser.relay.pairings', registry);
        return { ok: true, value: RuntimeAccountBrowserPairingSchema.parse({ code: found.code, pairingId: found.pairingId, generation: found.generation, trust: found.trust, endpoint, expiresAt: found.expiresAt }) };
      }
      for (const item of limits) {
        const window = tries.find(entry => entry.prefix === item.prefix);
        if (window) window.count++;
        else tries.push({ prefix: item.prefix, start: now, count: 1 });
      }
      registry.pairings = registry.pairings.filter(pairing => {
        if (pairing.state !== 'awaiting-key' || !pairing.shortCode || Date.parse(pairing.expiresAt) <= now) return true;
        pairing.misses++;
        return pairing.misses < CODE_TRIES.live;
      });
      await this.ctx.storage.transaction(async tx => {
        await tx.put('browser.relay.code-tries', tries.slice(-1024));
        await tx.put('browser.relay.pairings', registry);
      });
      return { ok: false, status: 404, code: 'PAIRING_CODE_REJECTED', message: 'That code is wrong, used or expired. Get a new one in GitSpace: Settings › Browsers › Pair a Chrome.' };
    });
  }
  /** A workspace's cloud browser session (`BrowserSessionDO`, by its object name) opened or is still in use (`open`),
   * or closed; the account counts the workspaces whose cloud browser is open. */
  async cloudOpen(session: string, open: boolean) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now(), sessions = Object.fromEntries(Object.entries(CloudSessions.parse(await this.ctx.storage.get('browser.relay.cloud') ?? {})).filter(([name, at]) => name !== session && now - at < CLOUD_OPEN_MS));
      if (open) sessions[session] = now;
      await this.ctx.storage.put('browser.relay.cloud', sessions);
    });
  }
  /** The cloud browser sessions whose browser is open now, by object name. */
  async openCloudSessions(): Promise<string[]> {
    const now = Date.now();
    return Object.entries(CloudSessions.parse(await this.ctx.storage.get('browser.relay.cloud') ?? {})).flatMap(([name, at]) => now - at < CLOUD_OPEN_MS ? [name] : []);
  }
  /** Closes the watches of paired Chromes' tabs whose viewer may no longer watch. */
  checkViewers(): Promise<void> { return this.watches.checkViewers(); }
  /** The pairings `viewer` sees as Settings › Browsers shows them (`browserVisible`), each with whose it is, what they
   * may do with it and whether it is their default Chrome, and how many workspaces have their cloud browser open. */
  async status(viewer: BrowserViewer) {
    const registry = await this.registry(), now = Date.now();
    const seen = registry.pairings.filter(pairing => browserVisible({ owner: pairing.ownerPrincipal }, viewer)), owners = await this.owners(seen), mine = await this.personDefault(viewer.principalId, seen);
    const cloudWorkspaces = (await this.openCloudSessions()).length;
    return RuntimeAccountBrowserRelayStatusSchema.parse({ cloudWorkspaces, teamManager: teamBrowserManager(viewer.accountRole), pairings: await Promise.all(seen.map(async pairing => {
      // An unconfirmed pairing reports nothing its extension said: its hello could claim anything.
      const confirmed = pairing.state === 'confirmed', chrome = owners.chrome(pairing);
      return { pairingId: pairing.pairingId, generation: pairing.generation, name: chromeName(pairing), note: pairing.note, state: pairing.state, expiresAt: pairing.expiresAt, pairedKeyFingerprint: pairing.publicKey ? await fingerprint(pairing.publicKey) : null, connected: !!this.connection(pairing.pairingId), extension: pairing.extension ?? null,
        chromeVersion: confirmed ? pairing.chromeVersion ?? null : null, platform: confirmed ? pairing.platform ?? null : null, seenAt: pairing.seenAt ?? null, pairedAt: pairing.pairedAt ?? null, agentsUsing: this.agentsUsing(pairing.pairingId),
        owner: owners.owner(pairing), yours: pairing.ownerPrincipal === viewer.principalId, canManage: browserManageRefusal(chrome, viewer) === null, canUnpair: browserUnpairRefusal(chrome, viewer) === null, yourDefault: pairing.pairingId === mine };
    })) });
  }
  /** Why `viewer` may not act on pairing `pairingId` by `rule`: unknown to them (also one they don't see), or refused. */
  private async refusal(viewer: BrowserViewer, pairingId: string, rule: (chrome: OwnedChrome, viewer: BrowserViewer) => string | null): Promise<BrowserRequestFailure | null> {
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    if (!pairing || !browserVisible({ owner: pairing.ownerPrincipal }, viewer)) return { ok: false, status: 404, code: 'PAIRING_NOT_FOUND', message: 'Unknown browser pairing' };
    const why = rule((await this.owners([pairing])).chrome(pairing), viewer);
    return why === null ? null : { ok: false, status: 403, code: 'BROWSER_FORBIDDEN', message: why };
  }
  /** `viewer` names a paired Chrome or sets its note for agents (`browserManageRefusal`); each shows wherever the Chrome
   * appears, in every project. */
  async setChrome(viewer: BrowserViewer, pairingId: string, change: { name?: string; note?: string }): Promise<BrowserRelayAnswer<RuntimeAccountBrowserRelayStatus>> {
    const name = change.name === undefined ? undefined : RuntimeBrowserNameSchema.parse(change.name), note = change.note === undefined ? undefined : RuntimeBrowserNoteSchema.parse(change.note);
    const refused = await this.refusal(viewer, pairingId, browserManageRefusal);
    if (refused) return refused;
    await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === pairingId);
      if (!pairing) return;
      if (name !== undefined) pairing.name = name;
      if (note !== undefined) pairing.note = note;
      await this.ctx.storage.put('browser.relay.pairings', registry);
    });
    if (name !== undefined) this.ctx.waitUntil(this.inform(pairingId));
    return { ok: true, value: await this.status(viewer) };
  }
  /** `viewer` confirms a pairing's fingerprint (`browserManageRefusal`): the Chrome is then usable as its owner's. */
  async confirm(viewer: BrowserViewer, pairingId: string, expectedFingerprint: string): Promise<BrowserRelayAnswer<RuntimeAccountBrowserRelayStatus>> {
    const refused = await this.refusal(viewer, pairingId, browserManageRefusal);
    if (refused) return refused;
    const confirmed = await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === pairingId);
      if (!pairing || pairing.state === 'awaiting-key' || !equalSecret(await fingerprint(pairing.publicKey), expectedFingerprint)) return false;
      if (pairing.state === 'pending-confirmation') pairing.pairedAt = new Date().toISOString();
      pairing.state = 'confirmed';
      await this.ctx.storage.put('browser.relay.pairings', registry);
      return true;
    });
    if (!confirmed) return { ok: false, status: 409, code: 'PAIRING_FINGERPRINT_MISMATCH', message: 'Browser fingerprint mismatch' };
    // A Chrome confirmed while connected hears about itself now, not at its next hello.
    this.ctx.waitUntil(this.inform(pairingId));
    this.ctx.waitUntil(this.team.chromeWaits());
    return { ok: true, value: await this.status(viewer) };
  }
  /** The Chrome a relay call of a workspace uses for `use` (`browser-owners.ts`): `pairingId`, else among the approved
   * Chromes it may use the default of the person `use` acts as, else the project default, else the only one
   * (`defaultChrome`). Each refusal says what the agent can do about it (pass a pairingId, or ask the user to pair,
   * approve, hold the workspace or open a Chrome). */
  async placement(projectId: string, pairingId: string | undefined, use: BrowserUse) {
    const [preferences, registry] = await Promise.all([this.projectPreferences(projectId), this.registry()]);
    const confirmed = registry.pairings.filter(item => item.state === 'confirmed'), owners = await this.owners(confirmed), bot = owners.bot(use.actor);
    const approvedHere = (pairing: StoredPairing) => preferences.approvals.some(approval => approval.pairingId === pairing.pairingId && approval.generation === pairing.generation);
    // The Chromes this workspace sees, as `projectSettings` lists them.
    const seen = confirmed.filter(item => item.ownerPrincipal === null || item.ownerPrincipal === use.actor || use.holders.includes(item.ownerPrincipal) || approvedHere(item));
    if (!seen.length) throw new Error(registry.pairings.some(item => item.state === 'pending-confirmation') ? UNCONFIRMED : NO_CHROME);
    const list = (pairings: StoredPairing[]) => pairings.map(item => this.describe(item)).join(', ');
    const approved = seen.filter(approvedHere);
    if (!approved.length) throw new Error(`No Chrome is approved for this project. Paired: ${list(seen)}. ${APPROVE_HINT}`);
    const refusal = (pairing: StoredPairing) => browserUseRefusal(owners.chrome(pairing), use, bot);
    const usable = approved.filter(item => refusal(item) === null);
    const named = approved.find(item => item.pairingId === pairingId), namedRefusal = named ? refusal(named) : null;
    if (namedRefusal) throw new Error(`${namedRefusal}. ${usable.length ? `Pass one of these pairingIds instead: ${list(usable)}.` : USE_HINT}`);
    if (!usable.length) throw new Error(`No Chrome approved for this project can be used here: ${approved.map(item => refusal(item)).join('; ')}. ${USE_HINT}`);
    // A default whose Chrome was forgotten, re-paired or reset, or that this use may not use, is no default.
    const selected = pairingId ?? defaultChrome(usable.map(item => item.pairingId), await this.personDefault(use.actor, confirmed), preferences.defaultPairingId)?.pairingId;
    if (!selected) throw new Error(`Several Chromes are approved for this project and none is the default of the person this turn acts for or of the project: ${list(usable)}. Pass the pairingId of the one to use, or ask the user to make one of their Chromes their default in Settings › You › Browsers, or a project Lead, Owner or Admin to make a team Chrome the project default.`);
    const pairing = usable.find(item => item.pairingId === selected);
    if (!pairing) throw new Error(`${pairingId ? `Chrome ${pairingId}` : 'The project default Chrome'} is not approved for this project. Approved: ${list(usable)}. Pass one of their pairingIds, or ask the user to approve that Chrome in Settings › Browsers or in this workspace’s Browser tab.`);
    if (!this.connection(pairing.pairingId)) throw this.offline(pairing, usable);
    const approval = await this.approved(projectId, pairing.pairingId, pairing.generation);
    return { kind: 'account-relay' as const, accountId: this.env.ACCOUNT_ID, pairingId: pairing.pairingId, generation: pairing.generation, approvalId: approval.approvalId };
  }
  /** `viewer` forgets a pairing (`browserUnpairRefusal`: its owner, or an Owner or Admin). The unpair is recorded first
   * (`BrowserTeam.chromeUnpaired`: the account audit log, and the owner's notice when `viewer` is someone else): the
   * audit row is written in the vault's own transaction, so when the vault cannot be reached the Chrome stays paired
   * and the caller is told to try again, and no Chrome is ever unpaired without its row. The transaction that drops the
   * pairing also drops every project's approvals of it, clears each project default naming it (bumping that project's
   * revision) and its owner's default when it is that, and deletes its Everything grants. */
  async unpair(viewer: BrowserViewer, pairingId: string): Promise<BrowserRelayAnswer<RuntimeAccountBrowserRelayStatus>> {
    const refused = await this.refusal(viewer, pairingId, browserUnpairRefusal);
    if (refused) return refused;
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    if (!pairing) return { ok: false, status: 404, code: 'PAIRING_NOT_FOUND', message: 'Unknown browser pairing' };
    const failed = await this.forgetPairing(pairing, viewer.principalId);
    return failed ?? { ok: true, value: await this.status(viewer) };
  }
  /** `principalId` left the team: `actor` (`SYSTEM_ACTOR` when GitSpace ended their access) unpairs every Chrome of
   * theirs. Answers those unpaired, and how many could not be recorded, which stay paired until it is called again. */
  async unpairAllOf(principalId: string, actor: string): Promise<{ unpaired: { pairingId: string; name: string }[]; failed: number }> {
    const unpaired: { pairingId: string; name: string }[] = [];
    let failed = 0;
    for (const pairing of (await this.registry()).pairings.filter(item => item.ownerPrincipal === principalId)) {
      if (await this.forgetPairing(pairing, actor) === null) unpaired.push({ pairingId: pairing.pairingId, name: chromeName(pairing) });
      else failed++;
    }
    return { unpaired, failed };
  }
  /** The Chromes `principalId` paired, by pairing. */
  async pairingsOf(principalId: string): Promise<string[]> {
    return (await this.registry()).pairings.filter(item => item.ownerPrincipal === principalId).map(item => item.pairingId);
  }
  private async ownerOf(pairingId: string): Promise<string | null> {
    return (await this.registry()).pairings.find(item => item.pairingId === pairingId)?.ownerPrincipal ?? null;
  }
  /** Unpairs a Chrome as `actor`, recorded first (`unpair`); null once done, else why not. */
  private async forgetPairing(pairing: StoredPairing, actor: string): Promise<BrowserRequestFailure | null> {
    const { pairingId } = pairing;
    try {
      await this.team.chromeUnpaired({ actor, owner: pairing.ownerPrincipal, name: chromeName(pairing), pairingId });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'browser_unpair_unrecorded', pairingId, error: String(error) }));
      return { ok: false, status: 503, code: 'UNPAIR_UNRECORDED', message: `"${chromeName(pairing)}" is still paired: GitSpace could not write its unpairing to the audit log. Try again.` };
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry();
      registry.pairings = registry.pairings.filter(item => item.pairingId !== pairingId);
      await this.ctx.storage.transaction(async tx => {
        await tx.put('browser.relay.pairings', registry);
        for (const [key, stored] of await tx.list({ prefix: 'browser.relay.project:' })) {
          const settings = ProjectSettings.parse(stored), approvals = settings.approvals.filter(item => item.pairingId !== pairingId);
          const defaultPairingId = settings.defaultPairingId === pairingId ? null : settings.defaultPairingId;
          if (approvals.length !== settings.approvals.length || defaultPairingId !== settings.defaultPairingId) await tx.put(key, { revision: settings.revision + 1, defaultPairingId, approvals });
        }
        for (const [key, stored] of await tx.list({ prefix: PERSON_DEFAULT })) if (stored === pairingId) await tx.delete(key);
        for (const key of (await tx.list({ prefix: `${EVERYTHING}${pairingId}:` })).keys()) await tx.delete(key);
      });
      this.bound(pairingId)?.socket.close(1008, 'Browser unpaired');
      this.disconnect(pairingId);
    });
    await this.shareLinks.endPairing(pairingId);
    this.watches.endPairing(pairingId);
    this.ctx.waitUntil(this.team.chromeWaits());
    return null;
  }
  /** A confirmed Chrome's name, its extension's protocol and whose it is; undefined for one not paired. */
  async chrome(pairingId: string): Promise<{ name: string; protocol: number; owner: RuntimeBrowserOwner } | undefined> {
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
    return pairing ? { name: chromeName(pairing), protocol: pairing.extension?.protocol ?? 0, owner: (await this.owners([pairing])).owner(pairing) } : undefined;
  }
  /** Why `principalId` may not watch, take over, share or allow Everything on the Chrome of `target` (a pairing, or a
   * live workspace group on it), from GitSpace (`browserOwnerRefusal`); null when they may or no such Chrome is live. */
  async ownerRefusal(target: { pairingId: string } | { groupId: string }, principalId: string): Promise<string | null> {
    const pairingId = 'pairingId' in target ? target.pairingId : (await this.liveGroup(target.groupId))?.pairingId;
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    return pairing ? browserOwnerRefusal((await this.owners([pairing])).chrome(pairing), principalId) : null;
  }
  async fetch(request: Request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket' || !/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.get('origin') ?? '') || new URL(request.url).search) return new Response('Forbidden', { status: 403 });
    const address = admissionPrefix(request.headers.get('cf-connecting-ip') ?? '');
    if (!address) return new Response('Client address required', { status: 403 });
    const { prefix, network } = address;
    const protocol = request.headers.get('sec-websocket-protocol');
    let admissionProof: z.infer<typeof AdmissionProof> | undefined;
    if (protocol) {
      try {
        if (protocol.length > 1024 || !/^gitspace-admission\.[A-Za-z0-9_-]+$/.test(protocol)) return new Response('Invalid admission proof', { status: 403 });
        admissionProof = AdmissionProof.parse(JSON.parse(atob(protocol.slice('gitspace-admission.'.length).replaceAll('-', '+').replaceAll('_', '/'))));
      } catch { return new Response('Invalid admission proof', { status: 403 }); }
    }
    const admission = await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now(), registry = await this.registry();
      if (!registry.pairings.length) return { status: 403 } as const;
      const stored = AdmissionWindows.optional().parse(await this.ctx.storage.get('browser.relay.admission'));
      const windows = stored ?? { prefixes: [], identities: [] };
      windows.prefixes = windows.prefixes.filter(window => now - window.start < 60_000);
      windows.identities = windows.identities.filter(window => now - window.start < 60_000 && registry.pairings.some(pairing => pairing.pairingId === window.pairingId));
      if (admissionProof) {
        const proof = admissionProof, pairing = registry.pairings.find(item => item.pairingId === proof.pairingId);
        if (!pairing || pairing.state !== 'confirmed' || pairing.generation !== proof.generation || proof.issuedAt > now || now - proof.issuedAt > 30_000) return { status: 403 } as const;
        try {
          const key = await crypto.subtle.importKey('raw', browserUnbase64(pairing.publicKey), 'Ed25519', false, ['verify']);
          if (!await crypto.subtle.verify('Ed25519', key, browserUnbase64(proof.signature), new TextEncoder().encode(`gitspace-browser-relay-v2:admission:${proof.pairingId}:${proof.generation}:${proof.issuedAt}:${proof.nonce}`))) return { status: 403 } as const;
        } catch { return { status: 403 } as const; }
        let window = windows.identities.find(item => item.pairingId === pairing.pairingId);
        // A socket still bound to this pairing does not refuse it: one that died without a close looks open here until
        // the platform notices, and the Chrome holding the key reconnects. Binding replaces it (`receive`).
        if (window?.nonces.includes(proof.nonce)) return { status: 403 } as const;
        if (window && window.nonces.length >= 8) return { status: 429 } as const;
        if (!window) { window = { pairingId: pairing.pairingId, start: now, nonces: [] }; windows.identities.push(window); }
        window.nonces.push(proof.nonce);
        // Keep every consumed nonce beyond its proof's lifetime, including late-window arrivals.
        window.start = now;
      } else {
        if (!registry.pairings.some(pairing => pairing.state === 'awaiting-key' && Date.parse(pairing.expiresAt) > now)) return { status: 403 } as const;
        const limits = [{ prefix, limit: 8 }, { prefix: network, limit: 32 }];
        if (limits.some(item => (windows.prefixes.find(window => window.prefix === item.prefix)?.count ?? 0) >= item.limit)) return { status: 429 } as const;
        for (const item of limits) {
          let window = windows.prefixes.find(window => window.prefix === item.prefix);
          if (!window) {
            if (windows.prefixes.length >= 1024) {
              // Never evict the aggregate history protecting a live candidate network.
              const active = new Set(this.candidates().map(({ state }) => state.network));
              const evict = windows.prefixes.findIndex(window => window.prefix !== network && !active.has(window.prefix));
              windows.prefixes.splice(evict, 1);
            }
            window = { prefix: item.prefix, start: now, count: 0 }; windows.prefixes.push(window);
          }
          window.count++;
        }
      }
      await this.ctx.storage.put('browser.relay.admission', windows);
      return { status: 101 } as const;
    });
    if (admission.status !== 101) return new Response('Browser admission rejected', { status: admission.status });
    // Proven identities never compete with the unauthenticated candidate pool.
    const budget = admissionProof ? `identity:${admissionProof.pairingId}` : prefix;
    let pending = 0, aggregate = 0;
    const anonymous = new Map<string, WebSocket[]>();
    for (const { socket, state } of this.candidates()) {
      if (state.budget === budget) pending++;
      if (state.network === network) aggregate++;
      if (state.network) { const entries = anonymous.get(state.network) ?? []; entries.push(socket); anonymous.set(state.network, entries); }
    }
    if (pending >= (admissionProof ? 1 : 4) || (!admissionProof && aggregate >= 16)) return new Response('Browser candidate capacity reached', { status: 429 });
    if (!admissionProof && [...anonymous.values()].reduce((total, entries) => total + entries.length, 0) >= 128) {
      // Bounded memory without letting existing anonymous networks exclude a new one.
      let largest: WebSocket[] = [];
      for (const entries of anonymous.values()) if (entries.length > largest.length) largest = entries;
      largest[0]?.close(1008, 'Browser candidate replaced');
    }
    const [client, socket] = Object.values(new WebSocketPair());
    const nonce = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    socket.serializeAttachment({ nonce, budget, network: admissionProof ? null : network, admittedPairingId: admissionProof?.pairingId ?? null, deadline: Date.now() + PAIRING_DEADLINE_MS } satisfies BrowserSocketState);
    this.ctx.acceptWebSocket(socket, [BROWSER_SOCKET_TAG]);
    socket.send(JSON.stringify({ pairing: 'challenge', serverNonce: nonce }));
    return new Response(null, { status: 101, webSocket: client, ...(protocol ? { headers: { 'sec-websocket-protocol': protocol } } : {}) });
  }
  /** The host relay forwards every message on a socket it `owns`. */
  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    if (this.shareLinks.owns(socket)) return this.shareLinks.message(socket, data).catch(() => closeOpenSocket(socket, 1011, 'Share message failed'));
    if (this.watches.owns(socket)) return this.watches.message(socket, data).catch(() => closeOpenSocket(socket, 1011, 'Watch message failed'));
    try { await this.receive(socket, data); }
    catch { closeOpenSocket(socket, 1008, 'Invalid browser message'); }
  }
  async webSocketClose(socket: WebSocket) {
    // A viewer's leaving reads its socket before the socket closes.
    const left = this.shareLinks.owns(socket) ? this.shareLinks.closed(socket) : this.watches.owns(socket) ? this.watches.closed(socket) : this.release(socket);
    socket.close();
    await left;
  }
  async webSocketError(socket: WebSocket) {
    const left = this.shareLinks.owns(socket) ? this.shareLinks.closed(socket) : this.watches.owns(socket) ? this.watches.closed(socket) : this.release(socket);
    closeOpenSocket(socket, 1011, 'Browser transport error');
    await left;
  }
  /** A Chrome's socket closed: its requests fail and, once it had said hello, its share viewers see it offline. */
  private async release(socket: WebSocket) {
    const state = BrowserSocket.safeParse(socket.deserializeAttachment());
    const pairingId = state.success ? state.data.pairingId : undefined;
    if (!state.success || !pairingId) return;
    if (this.connections.get(pairingId)?.socket === socket) this.disconnect(pairingId);
    // A socket replaced by the Chrome's newer connection leaves it online.
    const current = this.bound(pairingId);
    if (!state.data.product || (current && current.socket !== socket)) return;
    await this.seen(pairingId, false);
    await this.shareLinks.offline(pairingId);
    this.watches.offline(pairingId);
  }
  private async receive(socket: WebSocket, data: string | ArrayBuffer) {
    const state = BrowserSocket.parse(socket.deserializeAttachment());
    if (typeof data !== 'string' || data.length > 2_000_000) throw new Error('Invalid browser frame');
    if (!state.product && state.deadline <= Date.now()) return socket.close(1008, 'Pairing timed out');
    const raw: unknown = JSON.parse(data);
    if (!state.pairingId) {
      if (this.verifying.has(socket)) throw new Error('Pairing unavailable');
      this.verifying.add(socket);
      const proof = Proof.parse(raw);
      if (state.admittedPairingId && proof.pairingId !== state.admittedPairingId) throw new Error('Admission identity mismatch');
      const key = await crypto.subtle.importKey('raw', browserUnbase64(proof.publicKey), 'Ed25519', false, ['verify']);
      if (!await crypto.subtle.verify('Ed25519', key, browserUnbase64(proof.proof), new TextEncoder().encode(`gitspace-browser-relay-v2:client:${state.nonce}:${proof.clientNonce}`))) throw new Error('Invalid pairing signature');
      const accepted = await this.ctx.blockConcurrencyWhile(async () => {
        const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === proof.pairingId);
        if (!pairing || socket.readyState !== 1) return false;
        if (pairing.state === 'awaiting-key') {
          if (Date.parse(pairing.expiresAt) <= Date.now() || !proof.code || !equalSecret(pairing.code, proof.code)) return false;
          registry.pairings = registry.pairings.map(item => item === pairing ? { ...pairing, state: 'pending-confirmation', publicKey: proof.publicKey, code: null, expiresAt: null } : item);
          await this.ctx.storage.put('browser.relay.pairings', registry);
          this.ctx.waitUntil(this.team.chromeWaits());
        } else if (!equalSecret(pairing.publicKey, proof.publicKey)) return false;
        // The same key on a new socket is the same Chrome reconnecting: the socket it left is closed and forgotten.
        const previous = this.bound(pairing.pairingId);
        if (previous) {
          previous.socket.close(4001, 'Replaced by a newer connection');
          if (this.connections.get(pairing.pairingId)?.socket === previous.socket) this.disconnect(pairing.pairingId);
        }
        socket.serializeAttachment({ ...state, pairingId: pairing.pairingId } satisfies BrowserSocketState);
        return true;
      });
      if (!accepted) throw new Error('Pairing rejected');
      socket.send(JSON.stringify({ pairing: 'server' }));
      return;
    }
    const message = Reply.parse(raw);
    if (message.hello && message.Browser) {
      const extension = { version: message.extension ?? null, protocol: message.protocol ?? 0, updateRequired: browserExtensionUpdateRequired(message.protocol ?? 0) };
      // The product is `Chrome/<version>` (navigator.userAgent's); extensions 5.8 and later also say their OS.
      await this.recordHello(state.pairingId, { extension, chromeVersion: Number(/^Chrome\/(\d+)/.exec(message.Browser)?.[1]) || undefined, platform: message.platform });
      if (extension.updateRequired) {
        socket.send(JSON.stringify({ updateRequired: { protocol: extension.protocol, minimum: BROWSER_EXTENSION_PROTOCOL - 1 } }));
        return socket.close(1008, 'Extension update required');
      }
      socket.serializeAttachment({ ...state, product: message.Browser.slice(0, 100), ...(message.chromeInfo ? { chromeInfo: true } : {}), ...(message.controls ? { controls: true } : {}), ...(message.siteLevels ? { siteLevels: true } : {}), ...(message.takeover ? { takeover: true } : {}), ...(message.comments ? { comments: true } : {}), ...(message.powers ? { powers: true } : {}), ...(message.stepEnded ? { stepEnded: true } : {}), ...(message.addTab ? { addTab: true } : {}), ...(message.secureInput ? { secureInput: true } : {}), release: BROWSER_SOCKET_RELEASE } satisfies BrowserSocketState);
      // `groupActivity`: this relay takes each group's colour and agents in the extension's reports; `takeover`: the tabs
      // you hold (`held`) and each agent's tab (`targetId`) too; `comments`: the in-page comment tool's requests
      // (`BROWSER_COMMENT_PATH`); `powers`: this relay takes `everything` requests and sends `everything` notices;
      // `captureTracks`: a capture's steps, layout and comments tracks and its name; `addTab`: the popup's workspace
      // requests (`BROWSER_WORKSPACES_PATH`); `testPeople`: whom a group's app can be used as among them (`people`).
      socket.send(JSON.stringify({ ready: true, protocol: BROWSER_EXTENSION_PROTOCOL, groupActivity: true, takeover: true, comments: true, powers: true, captureTracks: true, addTab: true, testPeople: true }));
      this.ctx.waitUntil(this.retryRevocations(state.pairingId));
      this.ctx.waitUntil(this.shareLinks.online(state.pairingId).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_share_online_failed', pairingId: state.pairingId, error: String(error) }))));
      this.ctx.waitUntil(this.watches.online(state.pairingId).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_watch_online_failed', pairingId: state.pairingId, error: String(error) }))));
      this.ctx.waitUntil(this.inform(state.pairingId));
      if (message.powers) this.ctx.waitUntil(this.everythingOnline(state.pairingId).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_everything_online_failed', pairingId: state.pairingId, error: String(error) }))));
      return;
    }
    if (!state.product) throw new Error('Browser hello required');
    const connection = this.connection(state.pairingId);
    if (connection?.socket !== socket) throw new Error('Stale browser connection');
    this.ctx.waitUntil(this.seen(state.pairingId, true));
    if (message.group) {
      const report = message.group;
      if (report.agents) { connection.agents ??= new Map(); if (report.agents.length) connection.agents.set(report.groupId, report.agents.length); else connection.agents.delete(report.groupId); }
      this.ctx.waitUntil(this.groupReported(state.pairingId, report).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_group_report_failed', groupId: report.groupId, error: String(error) }))));
      // Owner watch: viewers of the group learn who holds their tab.
      this.ctx.waitUntil(this.watches.reported(state.pairingId, report.groupId, report.held).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_watch_holders_failed', groupId: report.groupId, error: String(error) }))));
      return;
    }
    if (message.capture) { const announcement = message.capture; this.ctx.waitUntil(this.captureAnnounced(state.pairingId, announcement).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_capture_announcement_failed', captureId: announcement.captureId, error: String(error) })))); return; }
    if (message.everything) { const asked = message.everything; this.ctx.waitUntil(this.everythingRequested(state.pairingId, asked)); return; }
    if (message.captureReplay) { const asked = message.captureReplay; this.ctx.waitUntil(this.captureReplayAsked(state.pairingId, asked).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_capture_replay_failed', captureId: asked.captureId, error: String(error) })))); return; }
    if (message.captureName) { const named = message.captureName; this.ctx.waitUntil(this.captureRenamed(state.pairingId, named).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_capture_rename_failed', captureId: named.captureId, error: String(error) })))); return; }
    if (message.shareFrame) {
      const frame = message.shareFrame;
      // Owner watch: frames under a watch's id go to its viewers, not a share's.
      if (this.watches.has(frame.shareId)) return this.watches.frame(state.pairingId, frame);
      this.ctx.waitUntil(this.shareLinks.frame(state.pairingId, frame).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_share_frame_failed', shareId: frame.shareId, error: String(error) }))));
      return;
    }
    if (message.share) {
      const event = message.share;
      if (this.watches.has(event.shareId)) return this.watches.event(state.pairingId, event);
      this.ctx.waitUntil(this.shareLinks.event(state.pairingId, event).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_share_event_failed', shareId: event.shareId, error: String(error) }))));
      return;
    }
    if (message.id !== undefined) { const pending = connection.pending.get(message.id); if (!pending) return; connection.pending.delete(message.id); pending.cancelTimer(); if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result); }
    else if (message.targetId) for (const listener of connection.listeners.get(message.targetId) ?? []) listener(message.fenced ? { method: 'disconnected' } : { method: message.method, params: message.params, sessionId: message.sessionId });
  }
  /** Keeps what a pairing's Chrome said in its hello (extension, Chrome version, OS) and that it was seen now. */
  private async recordHello(pairingId: string, hello: { extension: z.infer<typeof RuntimeBrowserExtensionSchema>; chromeVersion: number | undefined; platform: RuntimeBrowserPlatform | undefined }) {
    this.heardAt.set(pairingId, Date.now());
    await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === pairingId);
      if (!pairing) return;
      if ((pairing.extension?.updateRequired === true) !== hello.extension.updateRequired) this.ctx.waitUntil(this.team.chromeWaits());
      pairing.extension = hello.extension;
      if (hello.chromeVersion) pairing.chromeVersion = hello.chromeVersion;
      if (hello.platform) pairing.platform = hello.platform;
      pairing.seenAt = new Date().toISOString();
      await this.ctx.storage.put('browser.relay.pairings', registry);
    });
  }
  /** A Chrome was heard from: a message on its connection (`recent`), which renews `seenAt` at most every `SEEN_MS`,
   * or its connection closing, which always does. */
  private async seen(pairingId: string, recent: boolean) {
    const now = Date.now();
    if (recent && now - (this.heardAt.get(pairingId) ?? 0) < SEEN_MS) return;
    this.heardAt.set(pairingId, now);
    await this.ctx.blockConcurrencyWhile(async () => {
      const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === pairingId);
      if (!pairing || (recent && pairing.seenAt && now - Date.parse(pairing.seenAt) < SEEN_MS)) return;
      pairing.seenAt = new Date(now).toISOString();
      await this.ctx.storage.put('browser.relay.pairings', registry);
    });
  }
  /** A paired Chrome reported one of its workspace groups. The workspace keeps the tabs, each marked usable when it is
   * on the grant's origins or on the site you consented to by dragging it in, the scripts running there, and from an
   * extension that reports them the group's colour, the agents acting there and the tabs you hold. The agent's refs on
   * a tab you hold no longer apply. */
  private async groupReported(pairingId: string, report: RuntimeBrowserGroupReport) {
    const stored = await this.ctx.storage.get(`browser.account.group:${report.groupId}`);
    if (!stored || await this.ctx.storage.get(`browser.account.revoked:${report.groupId}`)) return;
    const grant = RuntimeAccountBrowserGroupRowSchema.parse(stored), placement = grant.placement;
    if (placement.kind !== 'account-relay' || placement.pairingId !== pairingId) return;
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    if (!pairing) return;
    for (const holder of report.held ?? []) this.runtime.invalidate(holder.targetId);
    const usable = (url: string, site: string | null) => {
      if (url === 'about:blank') return true;
      try { const { protocol, hostname } = new URL(url); return ['http:', 'https:'].includes(protocol) && [...grant.origins, ...(site ? [site] : [])].some(origin => browserOriginMatches(origin, hostname)); } catch { return false; }
    };
    await this.env.SPACE_AUTHORITY.getByName(`${this.env.ACCOUNT_ID}:${grant.workspaceId}`).browserGroupReported({ projectId: grant.projectId, workspaceId: grant.workspaceId }, {
      pairingId, browser: chromeName(pairing), groupId: grant.groupId, groupName: grant.groupName, origins: grant.origins, expiresAt: grant.expiresAt, reportedAt: new Date().toISOString(),
      tabs: report.tabs.map(tab => ({ ...tab, usable: usable(tab.url, tab.site) })), running: report.running, color: report.color ?? null, agents: report.agents ?? [], held: report.held ?? [],
    }, pairing.ownerPrincipal);
  }
  /** An archived or deleted workspace's groups lose their authority now; each Chrome closes the agent's tabs and lets
   * yours go now or when it next connects. */
  async retireWorkspace(projectId: string, workspaceId: string) {
    const ended: string[] = [];
    await this.ctx.storage.transaction(async tx => {
      for (const stored of (await tx.list({ prefix: 'browser.account.group:' })).values()) {
        const group = RuntimeAccountBrowserGroupRowSchema.parse(stored), placement = group.placement;
        if (group.projectId !== projectId || group.workspaceId !== workspaceId || placement.kind !== 'account-relay' || await tx.get(`browser.account.revoked:${group.groupId}`)) continue;
        await tx.put(`browser.account.revoked:${group.groupId}`, true);
        await tx.put(`browser.relay.revoke:${placement.pairingId}:${group.groupId}`, { pairingId: placement.pairingId, groupId: group.groupId });
        ended.push(group.groupId);
      }
    });
    for (const groupId of ended) { await this.shareLinks.endGroup(groupId); this.watches.endGroup(groupId); }
    await this.retryRevocations();
  }
  // Browser powers and Everything (`browser-powers.ts`).
  /** Everything on a workspace's group on a Chrome while it lasts, else null. */
  private async everythingOn(pairingId: string, projectId: string, workspaceId: string): Promise<BrowserEverything | null> {
    const stored = BrowserEverythingSchema.safeParse(await this.ctx.storage.get(`${EVERYTHING}${pairingId}:${projectId}:${workspaceId}`));
    return stored.success && Date.parse(stored.data.expiresAt) > Date.now() ? stored.data : null;
  }
  /** The projects a Chrome of person `owner` was approved for before people had a list of their own sites: what stood when
   * this was first asked. */
  async approvedBeforeLists(owner: string): Promise<string[]> {
    const key = 'browser.relay.approved-before-lists', schema = z.array(z.strictObject({ owner: z.string(), projectId: z.string() }));
    let kept = schema.optional().parse(await this.ctx.storage.get(key));
    if (kept === undefined) {
      const { pairings } = await this.registry(), prefix = 'browser.relay.project:';
      // A project whose row can't be read has nobody to keep.
      kept = [...await this.ctx.storage.list({ prefix })].flatMap(([name, stored]) => (ProjectSettings.safeParse(stored).data?.approvals ?? []).flatMap(({ pairingId, generation }) => {
        const person = pairings.find(pairing => pairing.pairingId === pairingId && pairing.generation === generation)?.ownerPrincipal ?? null;
        return person === null ? [] : [{ owner: person, projectId: name.slice(prefix.length) }];
      }));
      await this.ctx.storage.put(key, kept);
    }
    return kept.filter(entry => entry.owner === owner).map(({ projectId }) => projectId);
  }
  /** What a workspace's agents may do beyond its sites on each Chrome its project approved: the approval's powers,
   * Everything while it lasts, whether the extension enforces them (online, its hello said `powers`), its name and whose
   * it is (null: the team's). */
  async powers(projectId: string, workspaceId: string): Promise<{ pairingId: string; name: string; owner: string | null; powers: BrowserPower[]; supported: boolean; everything: BrowserEverything | null }[]> {
    const [preferences, registry] = await Promise.all([this.projectPreferences(projectId), this.registry()]);
    const confirmed = registry.pairings.filter(pairing => pairing.state === 'confirmed');
    const chromes = [];
    for (const pairing of confirmed) {
      const approval = preferences.approvals.find(item => item.pairingId === pairing.pairingId && item.generation === pairing.generation);
      if (approval) chromes.push({ pairingId: pairing.pairingId, name: chromeName(pairing), owner: pairing.ownerPrincipal, powers: approval.powers, supported: this.connection(pairing.pairingId)?.powers === true, everything: await this.everythingOn(pairing.pairingId, projectId, workspaceId) });
    }
    return chromes;
  }
  /** You allow Everything for a workspace on a Chrome for `BROWSER_EVERYTHING_MS`, or end it now, from GitSpace or that
   * Chrome's popup. Allowing takes the project's approval of the Chrome and its extension online with `powers`. The
   * workspace's group there shows it, and the workspace's Browser tab reads it again. */
  async everything(projectId: string, workspaceId: string, pairingId: string, on: boolean): Promise<BrowserEverything | null> {
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
    if (!pairing) throw new Error('That Chrome is no longer paired with this team');
    const key = `${EVERYTHING}${pairingId}:${projectId}:${workspaceId}`;
    let everything: BrowserEverything | null = null;
    if (on) {
      await this.approved(projectId, pairingId, pairing.generation);
      const connection = this.connection(pairingId);
      if (!connection) throw this.offline(pairing, []);
      if (!connection.powers) throw new Error(BROWSER_POWERS_UPDATE);
      everything = { expiresAt: new Date(Date.now() + BROWSER_EVERYTHING_MS).toISOString() };
      await this.ctx.storage.put(key, everything);
    } else await this.ctx.storage.delete(key);
    await this.tellEverything(pairingId, { projectId, workspaceId }, everything);
    return everything;
  }
  /** The workspace groups on a Chrome that were not revoked. */
  private async chromeGroups(pairingId: string) {
    const groups: z.infer<typeof RuntimeAccountBrowserGroupRowSchema>[] = [];
    for (const stored of (await this.ctx.storage.list({ prefix: 'browser.account.group:' })).values()) {
      const group = RuntimeAccountBrowserGroupRowSchema.parse(stored);
      if (group.placement.kind === 'account-relay' && group.placement.pairingId === pairingId && !await this.ctx.storage.get(`browser.account.revoked:${group.groupId}`)) groups.push(group);
    }
    return groups;
  }
  /** The Chrome's group of the workspace hears Everything as it is now (an extension whose hello said `powers`), and
   * the workspace's Browser tab reads it again. */
  private async tellEverything(pairingId: string, workspace: { projectId: string; workspaceId: string }, everything: BrowserEverything | null) {
    const connection = this.connection(pairingId);
    if (connection?.powers) for (const group of await this.chromeGroups(pairingId)) {
      if (group.projectId === workspace.projectId && group.workspaceId === workspace.workspaceId) connection.socket.send(JSON.stringify({ operation: 'everything', groupId: group.groupId, expiresAt: everything?.expiresAt ?? null } satisfies BrowserEverythingNotice));
    }
    await this.env.SPACE_AUTHORITY.getByName(`${this.env.ACCOUNT_ID}:${workspace.workspaceId}`).browserEverythingChanged(workspace)
      .catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_everything_notice_failed', workspaceId: workspace.workspaceId, error: String(error) })));
  }
  /** You allowed or ended Everything from the Chrome's popup or in-page toolbar, for the workspace of one of its groups.
   * The Chrome hears Everything as it then is, also when the request is refused. */
  private async everythingRequested(pairingId: string, request: BrowserEverythingRequest) {
    const stored = await this.ctx.storage.get(`browser.account.group:${request.groupId}`);
    const group = stored ? RuntimeAccountBrowserGroupRowSchema.parse(stored) : null;
    try {
      if (!group || group.placement.kind !== 'account-relay' || group.placement.pairingId !== pairingId || await this.ctx.storage.get(`browser.account.revoked:${group.groupId}`)) throw new Error('That workspace group is not live on this Chrome');
      await this.everything(group.projectId, group.workspaceId, pairingId, request.action === 'grant');
    } catch (error) {
      console.warn(JSON.stringify({ event: 'browser_everything_request_refused', pairingId, groupId: request.groupId, error: String(error) }));
      const current = group ? await this.everythingOn(pairingId, group.projectId, group.workspaceId) : null;
      this.connection(pairingId)?.socket.send(JSON.stringify({ operation: 'everything', groupId: request.groupId, expiresAt: current?.expiresAt ?? null } satisfies BrowserEverythingNotice));
    }
  }
  /** A Chrome whose extension enforces powers came online: each of its groups hears Everything that is on. */
  private async everythingOnline(pairingId: string) {
    const connection = this.connection(pairingId);
    if (!connection?.powers) return;
    for (const group of await this.chromeGroups(pairingId)) {
      const everything = await this.everythingOn(pairingId, group.projectId, group.workspaceId);
      if (everything) connection.socket.send(JSON.stringify({ operation: 'everything', groupId: group.groupId, expiresAt: everything.expiresAt } satisfies BrowserEverythingNotice));
    }
  }
  /** Tells a Chrome whose extension takes `chromeInfo` (its hello said so; older ones never get it) its name, when you
   * paired it (null for Chromes paired before that was recorded), the names of the projects that approved it, and the
   * project of each of its live workspace groups, for its popup. A project the account no longer lists is left out. */
  private async inform(pairingId: string): Promise<void> {
    const connection = this.connection(pairingId);
    if (!connection?.informed) return;
    try {
      const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
      if (!pairing) return;
      const [projects, settings, rows, revoked] = await Promise.all([this.env.USER_PROJECTS.getByName(this.env.ACCOUNT_ID).list(), this.ctx.storage.list({ prefix: 'browser.relay.project:' }), this.ctx.storage.list({ prefix: 'browser.account.group:' }), this.ctx.storage.list({ prefix: 'browser.account.revoked:' })]);
      const names = new Map(projects.map(project => [project.id, project.name]));
      const approved = [...settings].filter(([, stored]) => ProjectSettings.parse(stored).approvals.some(item => item.pairingId === pairingId && item.generation === pairing.generation)).flatMap(([key]) => names.get(key.slice('browser.relay.project:'.length)) ?? []);
      const live = [...rows.values()].map(stored => RuntimeAccountBrowserGroupRowSchema.parse(stored)).filter(group => group.placement.kind === 'account-relay' && group.placement.pairingId === pairingId && Date.parse(group.expiresAt) > Date.now() && !revoked.has(`browser.account.revoked:${group.groupId}`));
      const groups = live.flatMap(group => { const project = names.get(group.projectId); return project ? [{ groupId: group.groupId, project }] : []; });
      if (this.connection(pairingId) !== connection) return;
      connection.informed = new Set(live.map(group => group.groupId));
      connection.socket.send(JSON.stringify({ operation: 'chromeInfo', name: chromeName(pairing), pairedAt: pairing.pairedAt ?? null, projects: approved, groups }));
    } catch (error) { console.warn(JSON.stringify({ event: 'browser_chrome_info_failed', pairingId, error: String(error) })); }
  }
  /** A group the Chrome was not told about yet (a new one): it hears `chromeInfo` again before the group's authority. */
  private async informGroup(pairingId: string, connection: Connection, groupId: string): Promise<void> {
    if (connection.informed && !connection.informed.has(groupId)) await this.inform(pairingId);
  }
  private disconnect(pairingId: string) {
    const connection = this.connections.get(pairingId); if (!connection) return; this.connections.delete(pairingId);
    for (const pending of connection.pending.values()) { pending.cancelTimer(); pending.reject(new Error('Browser extension disconnected; effect outcome uncertain')); }
    for (const listeners of connection.listeners.values()) for (const listener of listeners) listener({ method: 'disconnected' });
    for (const [token, run] of this.scripts) if (run.connection === connection) this.dropScript(token, run, 1011, 'Chrome disconnected');
  }
  private request(pairingId: string, command: Record<string, unknown>, timeoutMs = 30_000) {
    const connection = this.connection(pairingId);
    if (!connection) throw new Error('Account Chrome extension is not connected');
    const id = ++connection.sequence, deferred = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => { connection.pending.delete(id); deferred.reject(new Error('Browser relay timeout; effect outcome uncertain')); }, timeoutMs);
    connection.pending.set(id, { ...deferred, cancelTimer: () => clearTimeout(timer) }); connection.socket.send(JSON.stringify({ ...command, id })); return deferred.promise;
  }
  async execute(authorization: RuntimeAccountBrowserAuthorization) {
    const placement = authorization.body.scope.placement;
    if (placement.kind !== 'account-relay') throw new Error('Account relay placement required');
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === placement.pairingId);
    if (!pairing || pairing.state !== 'confirmed') throw new Error('Browser fingerprint confirmation required');
    const body = await verifyRuntimeAccountBrowserAuthorization(authorization, pairing.trust);
    if (placement.generation !== pairing.generation) throw new Error('Browser pairing changed');
    // A workspace's own shares, and a pasted share link, name no Chrome of the call (`SHARE_MANAGEMENT`).
    const anyChrome = authorization.body.command.type === 'manage' && SHARE_MANAGEMENT[authorization.body.command.action] === true;
    if (!anyChrome) await this.dispatchApproval(authorization);
    const name = chromeName(pairing);
    if (!anyChrome && !this.connection(placement.pairingId)) throw this.offline(pairing, []);
    // The extension shows a single step acting until it hears the step ended, however it ended.
    try { return { ...await this.runtime.execute(authorization, AbortSignal.timeout(Math.max(1, Date.parse(body.expiresAt) - Date.now()))), browser: { pairingId: placement.pairingId, name } }; }
    finally {
      const connection = this.connection(placement.pairingId);
      if (body.command.type === 'execute' && connection?.stepEnded) connection.socket.send(JSON.stringify({ operation: 'stepEnded', attemptId: body.scope.attemptId }));
    }
  }
  private async authorize(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal) {
    signal.throwIfAborted(); const placement = authorization.body.scope.placement;
    if (placement.kind !== 'account-relay') throw new Error('Account relay placement required');
    await this.dispatchApproval(authorization);
    const connection = this.connection(placement.pairingId);
    if (!connection) throw new Error('Account Chrome extension is not connected');
    if (!connection.authorized.has(authorization.body.scope.attemptId)) {
      if (authorization.body.command.type === 'execute') {
        const { read, groupId } = authorization.body.command.grant.body;
        if (read && !connection.siteLevels) throw new Error(`${READ_SITES_UPDATE} ${read.join(', ')}`);
        if ((authorization.body.command.grant.body.powers || authorization.body.command.grant.body.everything) && !connection.powers) throw new Error(BROWSER_POWERS_UPDATE);
        await this.informGroup(placement.pairingId, connection, groupId);
      }
      await this.request(placement.pairingId, { operation: 'authorize', authorization }); connection.authorized.add(authorization.body.scope.attemptId);
    }
    // A single step's download uploads under its attempt while the step's authority lasts.
    const { body } = authorization, now = Date.now();
    if (body.command.type === 'execute' && body.command.args.action !== 'run') {
      for (const [attemptId, step] of this.steps) if (step.deadline <= now) this.steps.delete(attemptId);
      this.steps.set(body.scope.attemptId, { pairingId: placement.pairingId, groupId: body.command.grant.body.groupId, deadline: Math.min(Date.parse(body.expiresAt), Date.parse(body.dispatch.deadlineAt)) });
    }
    return { pairingId: placement.pairingId, connection };
  }
  async tabs(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal) { const { pairingId } = await this.authorize(authorization, signal); const command = authorization.body.command; if (command.type === 'manage') throw new Error('Tabs authorization required'); await this.dispatchApproval(authorization); return this.request(pairingId, { operation: 'tabs', groupId: command.type === 'execute' ? command.grant.body.groupId : command.groupId }); }
  /** One tab's preview (`manage` `preview`). The extension captures only a tab of the group the agent is already
   * using, so a preview never attaches Chrome's debugger on its own. */
  async preview(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<z.infer<typeof PreviewReply>> {
    const { scope, command } = authorization.body, placement = scope.placement;
    if (command.type !== 'manage' || command.action !== 'preview' || !command.groupId || !command.targetId || placement.kind !== 'account-relay') throw new Error('Preview authorization required');
    const { pairingId } = await this.authorize(authorization, signal);
    return PreviewReply.parse(await this.request(pairingId, { operation: 'preview', groupId: command.groupId, targetId: command.targetId }));
  }
  /** Stop, Close tab, Focus in Chrome, Take over, Resume agent and Show on page from the Browser tab on this Chrome's
   * workspace group (`stop`, `closeTab`, `focusTab`, `takeOver`, `resume`, `commentShow`), checked and handed to the
   * extension as any management request, and sent only to an extension whose hello said it takes them. */
  async control(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<Record<string, never>> {
    const { scope, command } = authorization.body, placement = scope.placement;
    const operation = command.type === 'manage' ? CONTROL_OPERATION[command.action] : undefined;
    if (command.type !== 'manage' || !operation || !command.groupId || (command.action !== 'stop' && !command.targetId) || (operation === 'showComment' && !command.threadId) || placement.kind !== 'account-relay') throw new Error('Browser control authorization required');
    const connection = this.connection(placement.pairingId);
    if (!connection?.controls) throw new Error('Update the GitSpace extension in this Chrome to stop, close or focus its tabs from GitSpace');
    if ((operation === 'takeOver' || operation === 'resume') && !connection.takeover) throw new Error('Update the GitSpace extension in this Chrome to 5.10 or later to take over its tabs from GitSpace');
    if (operation === 'showComment' && !connection.comments) throw new Error('Update the GitSpace extension in this Chrome to 5.11 or later to show comments on its pages');
    const { pairingId } = await this.authorize(authorization, signal);
    // The extension matches each field to the signed command, `device` and `threadId` included.
    await this.request(pairingId, { operation, groupId: command.groupId, ...(command.action === 'stop' ? {} : { targetId: command.targetId }), ...(command.action === 'takeOver' ? { device: command.device } : {}), ...(operation === 'showComment' ? { threadId: command.threadId } : {}) });
    return {};
  }
  /** Secure input's fill on this Chrome (`secure-input.ts`): the workspace's signed `manage` `secureFill`, verified and
   * approved as any request for this Chrome and handed to the extension, then the value beside it, sent once over the
   * Chrome's socket and kept nowhere here. The extension matches every field to the signed command and fills only
   * while the tab shows its origin; an offline Chrome, or one whose extension cannot fill, refuses. */
  async secureFill(authorization: RuntimeAccountBrowserAuthorization, value: string): Promise<RuntimeSecureFillResult> {
    const { scope, command } = authorization.body, placement = scope.placement;
    if (command.type !== 'manage' || command.action !== 'secureFill' || !command.groupId || !command.targetId || !command.origin || !command.fillKind || !command.secureInputId || (command.selector === undefined) === (command.ref === undefined) || placement.kind !== 'account-relay') throw new Error('Secure fill authorization required');
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === placement.pairingId);
    if (!pairing || pairing.state !== 'confirmed') throw new Error('Browser fingerprint confirmation required');
    const body = await verifyRuntimeAccountBrowserAuthorization(authorization, pairing.trust);
    if (placement.generation !== pairing.generation) throw new Error('Browser pairing changed');
    const connection = this.connection(placement.pairingId);
    const name = chromeName(pairing);
    if (!connection) return { refused: `Chrome "${name}" is offline` };
    if (!connection.secureInput) return { refused: `The GitSpace extension in Chrome "${name}" cannot fill secure input: update it to 5.14 or later` };
    await this.authorize(authorization, AbortSignal.timeout(Math.max(1, Date.parse(body.expiresAt) - Date.now())));
    const field = command.selector === undefined ? { ref: command.ref } : { selector: command.selector };
    return RuntimeSecureFillResultSchema.parse(await this.request(placement.pairingId, { operation: 'secureFill', groupId: command.groupId, targetId: command.targetId, origin: command.origin, ...field, kind: command.fillKind, secureInputId: command.secureInputId, value }));
  }
  /** How many agents use a Chrome now: the scripts and single steps its extension's reports last counted on its
   * groups, or, until its extension reports them (from 5.8, since this object last woke), its running scripts; none
   * while it is offline. */
  agentsUsing(pairingId: string): number {
    const connection = this.connection(pairingId);
    if (!connection) return 0;
    if (connection.agents) return [...connection.agents.values()].reduce((sum, count) => sum + count, 0);
    return [...this.scripts.keys()].filter(token => this.liveScript(token)?.pairingId === pairingId).length;
  }
  /** Records a tab you started capturing from the Browser tab (`captureStart`), or stops a capture on this Chrome,
   * yours from the extension included (`captureStop`). The extension records the tab's screencast frames and uploads
   * them through the upload API; a stop returns once they are in the drive. */
  async capture(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal): Promise<RuntimeBrowserCapture> {
    const { scope, command } = authorization.body, placement = scope.placement;
    if (command.type !== 'manage' || (command.action !== 'captureStart' && command.action !== 'captureStop') || !command.groupId || !command.captureId || placement.kind !== 'account-relay') throw new Error('Capture authorization required');
    const { captureId, groupId } = command, drive = this.drive(scope);
    const registry = await this.registry(), pairing = registry.pairings.find(item => item.pairingId === placement.pairingId);
    if (command.action === 'captureStop') {
      const stored = await this.ctx.storage.get(`${CAPTURE}${captureId}`);
      if (!stored) {
        const capture = await readCapture(drive, captureId);
        if (!capture) throw new Error('Unknown capture');
        return capture.state === 'recording' ? writeCapture(drive, { ...capture, endedAt: new Date().toISOString(), state: 'failed', reason: 'The recording on this Chrome was lost' }) : capture;
      }
      const row = CaptureRow.parse(stored);
      if (row.pairingId !== placement.pairingId || row.projectId !== scope.projectId || row.workspaceId !== scope.workspaceId) throw new Error('Capture outside this Chrome');
      const { pairingId } = await this.authorize(authorization, signal);
      let stopped: z.infer<typeof CaptureStopped>;
      try { stopped = CaptureStopped.parse(await this.request(pairingId, { operation: 'captureStop', captureId }, CAPTURE_STOP_MS)); }
      catch (error) { return await this.finishCapture(captureId, { state: 'failed', reason: error instanceof Error ? error.message : String(error), endedAt: new Date().toISOString(), tracks: {} }) ?? await readCapture(drive, captureId) ?? row.capture; }
      // A video ends with the extension's `end` once its file is in; frames end here.
      if (row.track === 'video') return await readCapture(drive, captureId) ?? row.capture;
      const frames = stopped.count && stopped.width && stopped.height ? { path: 'frames.bin', index: 'frames.json', count: stopped.count, width: stopped.width, height: stopped.height } : undefined;
      return await this.finishCapture(captureId, { state: frames ? 'saved' : 'failed', reason: frames ? null : 'The tab showed nothing to record', endedAt: new Date().toISOString(), tracks: frames ? { ...stopped.tracks, frames } : {}, name: stopped.name }) ?? await readCapture(drive, captureId) ?? row.capture;
    }
    if (!command.targetId) throw new Error('A capture names its tab');
    const group = await this.ctx.storage.get(`browser.account.group:${groupId}`);
    if (!group || await this.ctx.storage.get(`browser.account.revoked:${groupId}`)) throw new Error('This tab’s group has ended');
    const grant = RuntimeAccountBrowserGroupRowSchema.parse(group);
    if (grant.projectId !== scope.projectId || grant.workspaceId !== scope.workspaceId || grant.placement.kind !== 'account-relay' || grant.placement.pairingId !== placement.pairingId) throw new Error('Browser group outside this Chrome');
    const { pairingId } = await this.authorize(authorization, signal);
    const page = CaptureStarted.parse(await this.request(pairingId, { operation: 'captureStart', captureId, groupId, targetId: command.targetId }));
    const startedAt = new Date().toISOString(), browser = pairing ? chromeName(pairing) : 'Chrome';
    const capture = RuntimeBrowserCaptureSchema.parse({ version: 2, captureId, name: captureName(page.title, startedAt), by: 'you', source: 'relay', browser, target: { groupId, targetId: command.targetId }, page: { url: page.url.slice(0, 8192), title: page.title.slice(0, 500) }, startedAt, endedAt: null, state: 'recording', reason: null, tracks: {}, ...(pairing ? { person: await this.person(pairing) } : {}) });
    await this.ctx.storage.put(`${CAPTURE}${captureId}`, { pairingId, projectId: scope.projectId, workspaceId: scope.workspaceId, track: 'frames', capture, files: {} } satisfies CaptureRow);
    return writeCapture(drive, capture);
  }
  /** A capture you started in the extension began (`start`: listed as recording from now) or ended (`end`). */
  private async captureAnnounced(pairingId: string, announcement: z.infer<typeof CaptureAnnouncement>): Promise<void> {
    if (announcement.event === 'end') {
      const stored = await this.ctx.storage.get(`${CAPTURE}${announcement.captureId}`);
      if (stored && CaptureRow.parse(stored).pairingId === pairingId) await this.finishCapture(announcement.captureId, { state: announcement.state, reason: announcement.reason?.slice(0, 1024) ?? null, endedAt: announcement.endedAt, tracks: announcement.tracks, name: announcement.name });
      return;
    }
    if (await this.ctx.storage.get(`${CAPTURE}${announcement.captureId}`)) return;
    const group = await this.ctx.storage.get(`browser.account.group:${announcement.groupId}`);
    if (!group || await this.ctx.storage.get(`browser.account.revoked:${announcement.groupId}`)) return;
    const grant = RuntimeAccountBrowserGroupRowSchema.parse(group), pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    if (grant.placement.kind !== 'account-relay' || grant.placement.pairingId !== pairingId || !pairing) return;
    const capture = RuntimeBrowserCaptureSchema.parse({ version: 2, captureId: announcement.captureId, name: captureName(announcement.page.title, announcement.startedAt), by: 'you', source: 'relay', browser: chromeName(pairing),
      target: { groupId: announcement.groupId, targetId: announcement.targetId }, page: { url: announcement.page.url.slice(0, 8192), title: announcement.page.title.slice(0, 500) },
      startedAt: announcement.startedAt, endedAt: null, state: 'recording', reason: null, tracks: {}, person: await this.person(pairing) });
    await this.ctx.storage.put(`${CAPTURE}${announcement.captureId}`, { pairingId, projectId: grant.projectId, workspaceId: grant.workspaceId, track: announcement.track, capture, files: {} } satisfies CaptureRow);
    await writeCapture(this.drive(grant), capture);
  }
  /** You asked from the extension's saved-capture card to replay a capture: the workspace of the group it names, while
   * that group is live on this Chrome, tells its main agent. */
  private async captureReplayAsked(pairingId: string, asked: { captureId: string; groupId: string }): Promise<void> {
    const group = await this.ctx.storage.get(`browser.account.group:${asked.groupId}`);
    if (!group || await this.ctx.storage.get(`browser.account.revoked:${asked.groupId}`)) return;
    const grant = RuntimeAccountBrowserGroupRowSchema.parse(group), pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId);
    if (grant.placement.kind !== 'account-relay' || grant.placement.pairingId !== pairingId || !pairing) return;
    await this.env.SPACE_AUTHORITY.getByName(`${this.env.ACCOUNT_ID}:${grant.workspaceId}`).captureReplayAsked({ projectId: grant.projectId, workspaceId: grant.workspaceId }, { captureId: asked.captureId, pairingId, browser: chromeName(pairing), owner: pairing.ownerPrincipal });
  }
  /** You renamed a saved capture on the extension's saved-capture card: renamed while its group is live on this Chrome
   * and the capture is that group's. */
  private async captureRenamed(pairingId: string, named: { captureId: string; groupId: string; name: string }): Promise<void> {
    const group = await this.ctx.storage.get(`browser.account.group:${named.groupId}`);
    if (!group || await this.ctx.storage.get(`browser.account.revoked:${named.groupId}`)) return;
    const grant = RuntimeAccountBrowserGroupRowSchema.parse(group);
    if (grant.placement.kind !== 'account-relay' || grant.placement.pairingId !== pairingId) return;
    const drive = this.drive(grant), capture = await readCapture(drive, named.captureId);
    if (capture?.target?.groupId === named.groupId && capture.source === 'relay' && capture.state !== 'recording') await writeCapture(drive, { ...capture, name: named.name });
  }
  /** Saves a capture once: its tracks are those whose files completed, with the steps, layout and comments that came
   * along; saved with no video, frames or image, it failed. `name`: the one you gave it while capturing. Null when
   * another stop already saved it. */
  private async finishCapture(captureId: string, outcome: Pick<RuntimeBrowserCapture, 'state' | 'reason' | 'endedAt' | 'tracks'> & { name?: string }): Promise<RuntimeBrowserCapture | null> {
    const stored = await this.ctx.storage.get(`${CAPTURE}${captureId}`);
    if (!stored) return null;
    await this.ctx.storage.delete(`${CAPTURE}${captureId}`);
    const row = CaptureRow.parse(stored), { image, frames, video, steps, layout, comments } = outcome.tracks;
    const media = {
      ...(image && row.files['image.jpg'] !== undefined ? { image: { ...image, path: 'image.jpg' } } : {}),
      ...(frames && row.files['frames.bin'] !== undefined && row.files['frames.json'] !== undefined ? { frames: { ...frames, path: 'frames.bin', index: 'frames.json' } } : {}),
      ...(video && row.files['video.webm'] !== undefined ? { video: { ...video, path: 'video.webm' } } : {}),
    };
    const saved = outcome.state === 'saved' && Object.keys(media).length > 0;
    const tracks = { ...media, ...(steps && row.files['steps.json'] !== undefined ? { steps } : {}), ...(layout && row.files['layout.jsonl'] !== undefined ? { layout } : {}), ...(comments ? { comments } : {}) };
    const reason = saved ? outcome.reason : outcome.reason ?? (outcome.state === 'saved' ? 'The recording’s files did not reach the drive' : 'The recording failed');
    return writeCapture(this.drive(row), { ...row.capture, ...(outcome.name ? { name: outcome.name } : {}), endedAt: outcome.endedAt ?? new Date().toISOString(), state: saved ? 'saved' : 'failed', reason, tracks: saved ? tracks : {} });
  }
  /** One step of an upload from a Chrome (`browser-upload.ts`). */
  upload(step: BrowserUploadStep) { return this.uploads.step(step); }
  /** A request your Chrome's extension signed with its pairing key to make, end or list its share links. */
  async shareRequest(request: BrowserSignedRequest, body: unknown) {
    const signer = await browserRequestSigner(this.ctx.storage, pairingId => this.signingKey(pairingId), 'share', request);
    return signer.ok ? this.shareLinks.chromeRequest(signer.pairingId, body) : signer;
  }
  // Comments (`browser-comments.ts`): your Chrome's in-page comment tool, and threads changed in a workspace.
  /** A request your Chrome's in-page comment tool signed with its pairing key (`BROWSER_COMMENT_PATH`): a thread on the
   * page (its crop to the workspace's drive; on a capture's timeline for a capture this Chrome records in that
   * workspace), a reply, resolving one, or the page's threads. Each lands in the workspace of the group it names, a
   * group of this Chrome not revoked; you comment as the Chrome's owner (`person`). */
  async commentRequest(request: BrowserSignedRequest, body: unknown): Promise<{ ok: true; value: Record<string, unknown> } | BrowserRequestFailure> {
    const signer = await browserRequestSigner(this.ctx.storage, pairingId => this.signingKey(pairingId), 'comment', request);
    if (!signer.ok) return signer;
    const parsed = RuntimeBrowserCommentChromeRequestSchema.safeParse(body);
    if (!parsed.success) return { ok: false, status: 400, code: 'COMMENT_INVALID', message: `Invalid comment request: ${parsed.error.issues.map(issue => issue.message).join('; ')}` };
    const input = parsed.data;
    const stored = await this.ctx.storage.get(`browser.account.group:${input.groupId}`);
    const group = stored && !await this.ctx.storage.get(`browser.account.revoked:${input.groupId}`) ? RuntimeAccountBrowserGroupRowSchema.parse(stored) : undefined;
    if (!group || group.placement.kind !== 'account-relay' || group.placement.pairingId !== signer.pairingId) return { ok: false, status: 404, code: 'COMMENT_GROUP_UNKNOWN', message: 'This tab is in no workspace group of this Chrome' };
    const workspace = { projectId: group.projectId, workspaceId: group.workspaceId };
    const space = this.env.SPACE_AUTHORITY.getByName(`${this.env.ACCOUNT_ID}:${workspace.workspaceId}`);
    try {
      const signed = (await this.registry()).pairings.find(item => item.pairingId === signer.pairingId);
      if (!signed) return { ok: false, status: 404, code: 'COMMENT_GROUP_UNKNOWN', message: 'This Chrome is no longer paired' };
      const person = await this.person(signed), name = person.name.slice(0, 60).trim() || 'You';
      if (input.op === 'list') return { ok: true, value: { threads: await space.browserComments(workspace, { status: 'all', url: input.url, limit: 500 }), name } };
      let write: RuntimeBrowserCommentWrite;
      if (input.op === 'comment') {
        const capture = input.capture ? await this.ctx.storage.get(`${CAPTURE}${input.capture.captureId}`) : undefined;
        const row = capture ? CaptureRow.parse(capture) : undefined;
        if (input.capture && (!row || row.pairingId !== signer.pairingId || row.projectId !== workspace.projectId || row.workspaceId !== workspace.workspaceId)) return { ok: false, status: 404, code: 'COMMENT_CAPTURE_UNKNOWN', message: 'This Chrome records no such capture in this workspace' };
        const crop = input.crop ? browserUnbase64(input.crop) : null;
        if (crop && crop.byteLength > BROWSER_COMMENT_CROP_BYTES) return { ok: false, status: 413, code: 'COMMENT_CROP_TOO_LARGE', message: `A comment's crop is at most ${BROWSER_COMMENT_CROP_BYTES} bytes` };
        const cropFile = crop ? `${COMMENT_CROPS}${crypto.randomUUID()}.jpg` : undefined;
        if (crop && cropFile) await this.drive(workspace).write(cropFile, 'image/jpeg', crop);
        write = { op: 'comment', source: input.capture ? { kind: 'capture', ...input.capture } : { kind: 'chrome', pairingId: signer.pairingId }, page: input.page, anchor: { ...input.anchor, ...(cropFile ? { cropFile } : {}) }, text: input.text };
      } else write = input.op === 'reply' ? { op: 'reply', threadId: input.threadId, text: input.text } : { op: 'resolve', threadId: input.threadId, ...(input.reopen === undefined ? {} : { reopen: input.reopen }) };
      const thread = await space.browserCommentWrite(workspace, write, { kind: 'person', name, guest: false, ...(person.principalId ? { principalId: person.principalId } : {}) });
      await this.commentChanged(workspace, thread);
      return { ok: true, value: { thread } };
    } catch (error) { return { ok: false, status: 409, code: 'COMMENT_REFUSED', message: (error instanceof Error ? error.message : String(error)).slice(0, 1024) }; }
  }
  /** A thread of a workspace was made or changed, here or in the workspace (`browserRelayCommentChanged`): its share's
   * viewers see it, and each connected Chrome holding a group of that workspace whose extension takes them hears
   * `{operation:'comments', groupId, threadId}`, so its in-page tool reads the page's threads again. */
  async commentChanged(workspace: { projectId: string; workspaceId: string }, thread: RuntimeBrowserCommentThread): Promise<void> {
    await this.shareLinks.threadChanged(thread);
    const [rows, revoked] = await Promise.all([this.ctx.storage.list({ prefix: 'browser.account.group:' }), this.ctx.storage.list({ prefix: 'browser.account.revoked:' })]);
    for (const stored of rows.values()) {
      const group = RuntimeAccountBrowserGroupRowSchema.parse(stored), placement = group.placement;
      if (group.projectId !== workspace.projectId || group.workspaceId !== workspace.workspaceId || placement.kind !== 'account-relay' || revoked.has(`browser.account.revoked:${group.groupId}`)) continue;
      const connection = this.connection(placement.pairingId);
      if (connection?.comments) connection.socket.send(JSON.stringify({ operation: 'comments', groupId: group.groupId, threadId: thread.root.id }));
    }
  }
  // Adding a tab to a workspace from your Chrome's popup (`browser-workspaces.ts`).
  /** A request your Chrome's popup signed with its pairing key (`BROWSER_WORKSPACES_PATH`), from an extension whose
   * hello said `addTab`. Only the workspaces the Chrome may be used in are offered: a team Chrome's are those of the
   * projects that approved it; a person's Chrome's, those of the projects its owner sees (every one for an Owner), and
   * none once its owner is not among the team's people. `list`: those active workspaces, at most
   * `BROWSER_WORKSPACE_CHOICES`: those of the projects that approved this Chrome first, the one whose group here was used
   * last first, then the most recently changed; then those of the other projects. `add`: the workspace makes or renews
   * its group on this Chrome, and the tab joins it as if you dragged it in; refused outside those workspaces, and where
   * the project has not approved this Chrome. `people` is answered with the workspace of that group on this Chrome
   * (`peopleOf`), for whose test people the route answers (`groupPeople`). */
  async workspaceRequest(request: BrowserSignedRequest, body: unknown): Promise<{ ok: true; value: { workspaces: RuntimeBrowserWorkspaceChoice[] } | { groupId: string } | { peopleOf: { projectId: string; workspaceId: string } } } | BrowserRequestFailure> {
    const signer = await browserRequestSigner(this.ctx.storage, pairingId => this.signingKey(pairingId), 'workspace', request);
    if (!signer.ok) return signer;
    const parsed = RuntimeBrowserWorkspaceChromeRequestSchema.safeParse(body);
    if (!parsed.success) return { ok: false, status: 400, code: 'WORKSPACE_INVALID', message: `Invalid workspace request: ${parsed.error.issues.map(issue => issue.message).join('; ')}` };
    const { pairingId } = signer, input = parsed.data;
    const connection = this.connection(pairingId);
    if (!connection) return { ok: false, status: 409, code: 'WORKSPACE_CHROME_OFFLINE', message: 'This Chrome is not connected to GitSpace; adding a tab to a workspace needs it connected' };
    if (!connection.addTab) return { ok: false, status: 409, code: 'WORKSPACE_UPDATE_REQUIRED', message: ADD_TAB_UPDATE };
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === pairingId && item.state === 'confirmed');
    if (!pairing) return { ok: false, status: 404, code: 'WORKSPACE_CHROME_UNKNOWN', message: 'This Chrome is no longer paired with this team' };
    const [directory, settings, groups] = await Promise.all([this.env.USER_PROJECTS.getByName(this.env.ACCOUNT_ID).directorySnapshot(), this.ctx.storage.list({ prefix: 'browser.relay.project:' }), this.chromeGroups(pairingId)]);
    const approved = new Set([...settings].filter(([, stored]) => ProjectSettings.parse(stored).approvals.some(item => item.pairingId === pairingId && item.generation === pairing.generation)).map(([key]) => key.slice('browser.relay.project:'.length)));
    const projects = new Map(directory.projects.filter(project => LISTED_PROJECTS[project.lifecycle]).map(project => [project.id, project.name]));
    const workspaces = directory.workspaces.filter(workspace => workspace.lifecycle === 'active' && projects.has(workspace.projectId));
    const owner = pairing.ownerPrincipal === null ? null : (await this.team.people()).find(person => person.principalId === pairing.ownerPrincipal);
    const reachable = pairing.ownerPrincipal === null ? approved : new Set(owner ? (await this.env.USER_PROJECTS.getByName(this.env.ACCOUNT_ID).visibleProjects({ principalId: owner.principalId, accountRole: owner.accountRole })).map(project => project.id) : []);
    if (input.op === 'list') {
      // A group's grant is renewed on each use, so the latest expiry is the group used last.
      const used = new Map<string, number>();
      for (const group of groups) used.set(`${group.projectId}:${group.workspaceId}`, Math.max(used.get(`${group.projectId}:${group.workspaceId}`) ?? 0, Date.parse(group.expiresAt)));
      const lastUsed = (workspace: { id: string; projectId: string }) => used.get(`${workspace.projectId}:${workspace.id}`) ?? 0;
      const listed = workspaces.filter(workspace => reachable.has(workspace.projectId)).toSorted((left, right) => Number(approved.has(right.projectId)) - Number(approved.has(left.projectId)) || lastUsed(right) - lastUsed(left) || Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
      return { ok: true, value: { workspaces: listed.slice(0, BROWSER_WORKSPACE_CHOICES).map(workspace => ({ projectId: workspace.projectId, project: projects.get(workspace.projectId) ?? '', workspaceId: workspace.id, name: workspace.name, approved: approved.has(workspace.projectId) }) satisfies RuntimeBrowserWorkspaceChoice) } };
    }
    const asked = input.op === 'people' ? groups.find(({ groupId }) => groupId === input.groupId) : input;
    const workspace = asked && workspaces.find(item => item.id === asked.workspaceId && item.projectId === asked.projectId);
    if (!workspace) return { ok: false, status: 404, code: 'WORKSPACE_UNKNOWN', message: 'That is not an active workspace of this team' };
    if (!reachable.has(workspace.projectId)) {
      const name = owner?.name.slice(0, 128) || 'Someone';
      return { ok: false, status: 403, code: 'WORKSPACE_CHROME_REFUSED', message: pairing.ownerPrincipal === null
        ? 'This team Chrome is used only in the projects that approved it, and that workspace’s project has not: its Leads, an Owner or an Admin approve it in GitSpace, Settings › Browsers'
        : `This Chrome is ${name}’s, used only in the projects ${name} is in, and that workspace’s project is not one of them` };
    }
    if (!approved.has(workspace.projectId)) return { ok: false, status: 403, code: 'WORKSPACE_CHROME_UNAPPROVED', message: `This Chrome isn't approved in ${projects.get(workspace.projectId)}: approve it in GitSpace, Settings › Browsers` };
    if (input.op === 'people') return { ok: true, value: { peopleOf: { projectId: workspace.projectId, workspaceId: workspace.id } } };
    try {
      const groupId = await this.env.SPACE_AUTHORITY.getByName(`${this.env.ACCOUNT_ID}:${workspace.id}`).browserTabGroup({ projectId: workspace.projectId, workspaceId: workspace.id }, pairingId);
      await this.request(pairingId, { operation: 'adoptTab', groupId, targetId: input.targetId });
      return { ok: true, value: { groupId } };
    } catch (error) { return { ok: false, status: 409, code: 'WORKSPACE_ADD_REFUSED', message: (error instanceof Error ? error.message : String(error)).slice(0, 1024) }; }
  }
  /** A workspace's share links, live and ended in the last day, newest first. */
  shares(projectId: string, workspaceId: string): Promise<RuntimeBrowserShare[]> { return this.shareLinks.list(projectId, workspaceId); }
  /** You share a tab of a workspace's Chrome group from its Browser tab: the group must be live on an approved Chrome
   * whose extension shares tabs, and the tab must be in it. */
  async shareCreate(input: { projectId: string; workspaceId: string; groupId: string; targetId: string; comment: boolean; expiresInMinutes: number }): Promise<RuntimeBrowserShare> {
    const group = await this.liveGroup(input.groupId);
    if (!group || group.projectId !== input.projectId || group.workspaceId !== input.workspaceId) throw new Error('This workspace has no live Chrome group with that id');
    await this.approved(input.projectId, group.pairingId, group.generation);
    return this.shareLinks.create(group.pairingId, input, { projectId: input.projectId, workspaceId: input.workspaceId, groupId: input.groupId });
  }
  /** Who made a share from a workspace's Browser tab, recorded so their leaving ends it (`endSharesOf`). */
  shareMadeBy(shareId: string, principalId: string): Promise<void> { return this.shareLinks.madeBy(shareId, principalId); }
  /** `principalId` left the team, or a project: their tab shares and capture shares there end. Answers what they shared. */
  async endSharesOf(principalId: string, projectId: string | null): Promise<{ id: string; name: string; projectId: string | null }[]> {
    return [...await this.shareLinks.endSharesOf(principalId, projectId), ...await this.captureShares.endSharesOf(principalId, projectId)];
  }
  /** You end one of a workspace's share links. */
  shareRevoke(projectId: string, workspaceId: string, shareId: string): Promise<RuntimeBrowserShare> { return this.shareLinks.revoke(projectId, workspaceId, shareId); }
  /** A share link you pasted into a workspace connects its tab to that workspace's group on its Chrome (`groupId`); with
   * no live group there yet, `needsGroup` names the Chrome to make one on. */
  shareConnect(input: { projectId: string; workspaceId: string; shareId: string; secret: string; groupId?: string }): Promise<{ connected: RuntimeBrowserConnectedTab } | { needsGroup: { pairingId: string } }> { return this.shareLinks.connect(input); }
  /** A share link's greeting, for its secret; null for an unknown share or a wrong secret alike. `owner`: asked by one
   * of the account's devices, which also learn the Chrome's name. */
  sharePreview(shareId: string, secret: string, owner: boolean) { return this.shareLinks.preview(shareId, secret, owner); }
  /** Room for one more viewer of a live share, for its secret. */
  shareJoin(shareId: string, secret: string) { return this.shareLinks.join(shareId, secret); }
  /** A viewer's live socket (`GET /api/shares/<shareId>/live`). */
  shareFetch(request: Request) { return this.shareLinks.accept(request); }
  /** The Watch dialog's socket on one of this account's Chrome tabs, checked by the route (`serveBrowserWatch`). */
  watchFetch(request: Request) { return this.watches.accept(request); }
  /** The host relay's alarm: shares and capture shares past their expiry end and viewer sockets that never said hello close. */
  async alarm() { await this.shareLinks.alarm(); await this.captureShares.alarm(); }
  /** The earliest share or capture share deadline the host's alarm must wake for; null when none. */
  async nextDeadline() {
    const next = Math.min(await this.shareLinks.nextDeadline() ?? Infinity, await this.captureShares.nextDeadline() ?? Infinity);
    return Number.isFinite(next) ? next : null;
  }
  /** Capture share links (`browser-capture-share.ts`): a workspace's, made from its Browser tab, ended from it; a
   * request your Chrome signed (its saved card's Share); a link's greeting, open, file check and comments. */
  captureShareList(workspace: { projectId: string; workspaceId: string }) { return this.captureShares.list(workspace); }
  captureShareCreate(workspace: { projectId: string; workspaceId: string }, input: { captureId: string; comment: boolean; expiresInMinutes: number }, by: string | null) { return this.captureShares.create(workspace, input, { name: 'you', pairingId: null, principalId: by }); }
  captureShareRevoke(workspace: { projectId: string; workspaceId: string }, captureShareId: string) { return this.captureShares.revoke(workspace, captureShareId); }
  async captureShareRequest(request: BrowserSignedRequest, body: unknown) {
    const signer = await browserRequestSigner(this.ctx.storage, pairingId => this.signingKey(pairingId), 'share', request);
    return signer.ok ? this.captureShares.chromeRequest(signer.pairingId, body) : signer;
  }
  captureSharePreview(captureShareId: string, secret: string) { return this.captureShares.preview(captureShareId, secret); }
  captureShareOpen(captureShareId: string, secret: string, viewer: CaptureShareViewer) { return this.captureShares.open(captureShareId, secret, viewer); }
  captureShareLive(captureShareId: string) { return this.captureShares.live(captureShareId); }
  captureShareComment(captureShareId: string, viewer: CaptureShareViewer, request: RuntimeBrowserCaptureShareComment) { return this.captureShares.comment(captureShareId, viewer, request); }
  /** A workspace group that is neither revoked nor expired, on a Chrome, with that Chrome's pairing. */
  private async liveGroup(groupId: string) {
    const stored = await this.ctx.storage.get(`browser.account.group:${groupId}`);
    if (!stored || await this.ctx.storage.get(`browser.account.revoked:${groupId}`)) return undefined;
    const group = RuntimeAccountBrowserGroupRowSchema.parse(stored), placement = group.placement;
    return placement.kind === 'account-relay' && Date.parse(group.expiresAt) > Date.now() ? { projectId: group.projectId, workspaceId: group.workspaceId, pairingId: placement.pairingId, generation: placement.generation } : undefined;
  }
  async open(authorization: RuntimeAccountBrowserAuthorization, signal: AbortSignal) {
    const { pairingId, connection } = await this.authorize(authorization, signal);
    const command = authorization.body.command; if (command.type !== 'execute') throw new Error('Browser execution authorization required');
    await this.dispatchApproval(authorization);
    const opened = z.object({ targetId: z.string(), sessionId: z.string() }).parse(await this.request(pairingId, { operation: 'open', grant: command.grant }));
    if (command.args.action !== 'tabs' && command.args.action !== 'run' && command.args.targetId && opened.targetId !== command.args.targetId) throw new Error('Browser target mismatch');
    let listeners = connection.listeners.get(opened.targetId); if (!listeners) { listeners = new Set(); connection.listeners.set(opened.targetId, listeners); }
    const registered = listeners;
    const channel: BrowserChannel = { send: async (method, params = {}, sessionId) => { if (Date.parse(command.grant.body.expiresAt) <= Date.now() || sessionId && sessionId !== opened.sessionId || this.connection(pairingId) !== connection) throw new Error('Browser channel expired or outside session'); await this.dispatchApproval(authorization); return this.request(pairingId, { operation: 'command', targetId: opened.targetId, sessionId: opened.sessionId, method, params }); }, subscribe: listener => { registered.add(listener); return () => { registered.delete(listener); }; }, close: async () => { registered.clear(); } };
    return { targetId: opened.targetId, channel };
  }
  /** Begins a script on a Chrome (`browser.run`, docs/APERTURE-DESIGN.md §6.1). The run's authority is checked as for
   * a single step, the extension stores it by attempt, and the returned token admits the script's CDP connection
   * (`BROWSER_SCRIPT_PATH`) until the run ends or its deadline passes. */
  async scriptBegin(authorization: RuntimeAccountBrowserAuthorization): Promise<{ token: string }> {
    const now = Date.now();
    for (const [token, run] of this.scripts) if (run.deadline <= now) await this.endScript(token, run, 'Script run expired');
    for (const [token, followed] of this.runDownloads) if (followed.deadline + RELEASE_MS <= now) { followed.list.end(); this.runDownloads.delete(token); }
    const { scope, command } = authorization.body, placement = scope.placement;
    if (placement.kind !== 'account-relay') throw new Error('Account relay placement required');
    if (command.type !== 'execute' || command.args.action !== 'run') throw new Error('Browser script authorization required');
    const pairing = (await this.registry()).pairings.find(item => item.pairingId === placement.pairingId);
    if (!pairing || pairing.state !== 'confirmed') throw new Error('Browser fingerprint confirmation required');
    const body = await verifyRuntimeAccountBrowserAuthorization(authorization, pairing.trust);
    if (placement.generation !== pairing.generation) throw new Error('Browser pairing changed');
    await this.dispatchApproval(authorization);
    const connection = this.connection(placement.pairingId);
    if (!connection) throw this.offline(pairing, []);
    const read = command.grant.body.read;
    if (read && !connection.siteLevels) throw new Error(`${READ_SITES_UPDATE} ${read.join(', ')}`);
    if ((command.grant.body.powers || command.grant.body.everything) && !connection.powers) throw new Error(BROWSER_POWERS_UPDATE);
    const claim = `browser.account.claim:${scope.projectId}:${scope.workspaceId}:${scope.attemptId}`;
    if (await this.ctx.storage.get(claim)) throw new Error('Browser authorization already consumed');
    await this.ctx.storage.put(claim, body.expiresAt);
    await this.runtime.recordGroup(scope, RuntimeAccountBrowserGrantSchema.parse(command.grant.body));
    await this.informGroup(placement.pairingId, connection, command.grant.body.groupId);
    await this.request(placement.pairingId, { operation: 'authorize', authorization });
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const deadline = Math.min(Date.parse(body.expiresAt), Date.parse(body.dispatch.deadlineAt));
    this.scripts.set(token, { authorization, grant: command.grant, pairingId: placement.pairingId, attemptId: scope.attemptId, deadline, connection });
    this.runDownloads.set(token, { attemptId: scope.attemptId, deadline, list: new DownloadList() });
    return { token };
  }
  /** Ends a script: its CDP connection closes and the extension refuses its attempt from now on, having finished
   * uploading the run's downloads, which are returned as the run followed them, with what the script was waiting on in
   * your Chrome as it ended (`RelayBrowser.waiting`). */
  async scriptEnd(token: string): Promise<{ downloads: ScriptDownload[]; stopped: string | null; waiting: string | null }> {
    const run = this.scripts.get(token), taken = this.takenScripts.delete(token);
    const waiting = run?.browser?.waiting() ?? null;
    if (run) await this.endScript(token, run, 'Script ended');
    const followed = this.runDownloads.get(token);
    this.runDownloads.delete(token);
    followed?.list.end();
    return { downloads: followed?.list.downloads ?? [], stopped: taken ? SCRIPT_TAKEN_REFUSAL : null, waiting };
  }
  /** A script run's downloads on your Chrome once they differ from `version` (`DownloadList.state`), for its browser
   * session: at once when they do, else at the next start or settle, the run's end or its deadline. A run that ended
   * answers at once, `ended` true. */
  async scriptDownloads(token: string, version: number): Promise<ScriptDownloads> {
    const followed = this.runDownloads.get(token);
    if (!followed) return { version, ended: true, downloads: [] };
    const lapsed = Promise.withResolvers<void>();
    const timer = setTimeout(lapsed.resolve, Math.max(0, followed.deadline - Date.now()));
    try { return await followed.list.state(version, lapsed.promise); } finally { clearTimeout(timer); }
  }
  /** A download upload began, finished or failed on your Chrome: a script run's goes to its run's list, a single step's
   * to the steps of its workspace on that Chrome. */
  private async downloadChanged(upload: BrowserDownloadUpload, outcome: DownloadOutcome | null): Promise<void> {
    const { attemptId, name, targetId, url } = upload.target;
    const run = [...this.runDownloads.values()].find(followed => followed.attemptId === attemptId);
    if (run) {
      if (outcome) run.list.settle(upload.uploadId, outcome);
      else run.list.start({ id: upload.uploadId, targetId, url, name });
      return;
    }
    const owner = `${upload.projectId}:${upload.workspaceId}:${upload.pairingId}`;
    if (outcome) await this.stepDownloads.settle(owner, upload.uploadId, outcome);
    else await this.stepDownloads.begin(owner, { id: upload.uploadId, targetId, url, name });
  }
  /** A script's CDP connection, from its sandbox through `BrowserSessionCdp`: `BROWSER_SCRIPT_PATH<token>/<cursor
   * label>`. Public requests never reach this path (index.ts forwards only `/ws` and `/tunnel/` to the relay object);
   * the token admits one connection, only while its run is live. The script sees the workspace group as a browser,
   * with the ghost cursor on its tabs. */
  async scriptFetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a CDP WebSocket', { status: 426 });
    const [token = '', label = ''] = new URL(request.url).pathname.slice(BROWSER_SCRIPT_PATH.length).split('/');
    const run = this.liveScript(token);
    if (!run || run.browser) return new Response('Unknown or ended script run', { status: 404 });
    const browser = new RelayBrowser({
      product: run.connection.product, grant: run.grant, attemptId: run.attemptId,
      request: async message => {
        if (this.liveScript(token) !== run) throw new Error('The script run ended');
        await this.dispatchApproval(run.authorization);
        try { return await this.request(run.pairingId, message); }
        catch (error) {
          // You took one of its tabs over: the script ends now, its connection closing with why, rather than its
          // Playwright retrying the refused command until it times out.
          if (error instanceof Error && error.message === SCRIPT_TAKEN_REFUSAL && this.scripts.get(token) === run) {
            this.takenScripts.add(token);
            await this.endScript(token, run, SCRIPT_TAKEN_REFUSAL);
          }
          throw error;
        }
      },
      listen: (targetId, listener) => {
        let listeners = run.connection.listeners.get(targetId);
        if (!listeners) { listeners = new Set(); run.connection.listeners.set(targetId, listeners); }
        const registered = listeners.add(listener);
        return () => { registered.delete(listener); };
      },
    });
    run.browser = browser;
    const shim = await CdpBrowserShim.open(browser);
    if (this.scripts.get(token) !== run) return new Response('Unknown or ended script run', { status: 404 });
    const { socket, response } = serveCdpSocket(shim, { cursor: { label: decodeURIComponent(label).slice(0, 64) || 'Agent' } }, () => { void browser.close(); });
    run.socket = socket;
    return response;
  }
  /** A running script, or none once its run ended, its deadline passed or its Chrome reconnected. */
  private liveScript(token: string): ScriptRun | undefined {
    const run = this.scripts.get(token);
    if (!run) return undefined;
    if (run.deadline > Date.now() && this.connections.get(run.pairingId) === run.connection) return run;
    this.ctx.waitUntil(this.endScript(token, run, 'Script run expired'));
    return undefined;
  }
  private async endScript(token: string, run: ScriptRun, reason: string): Promise<void> {
    this.dropScript(token, run, 1000, reason);
    // The extension refuses the attempt from now on and lets the run's tabs go; they stay in the workspace group.
    if (this.connections.get(run.pairingId) === run.connection) await this.request(run.pairingId, { operation: 'release', attemptId: run.attemptId }, RELEASE_MS).catch((error: unknown) => console.warn(JSON.stringify({ event: 'browser_script_release_failed', pairingId: run.pairingId, error: String(error) })));
  }
  private dropScript(token: string, run: ScriptRun, code: number, reason: string): void {
    this.scripts.delete(token);
    void run.browser?.close();
    if (run.socket) closeOpenSocket(run.socket, code, reason);
  }
  private async retryRevocations(pairingId?: string) {
    const prefix = pairingId ? `browser.relay.revoke:${pairingId}:` : 'browser.relay.revoke:';
    for (const [key, stored] of await this.ctx.storage.list({ prefix })) {
      const intent = RevocationIntent.parse(stored);
      if (!this.connection(intent.pairingId)) continue;
      try {
        await this.revoke(intent.groupId, intent.pairingId);
        await this.ctx.storage.delete(key);
      } catch { /* Authority stays revoked; retain the durable closure intent for the next hello. */ }
    }
  }
  /** A workspace group was revoked: shares of its tabs end, and its Chrome, when connected, lets the group go. */
  async revoke(groupId: string, pairingId: string) {
    await this.shareLinks.endGroup(groupId);
    this.watches.endGroup(groupId);
    if (this.connection(pairingId)) await this.request(pairingId, { operation: 'revoke', groupId });
  }
}
