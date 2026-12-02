import { describe, expect, it } from 'bun:test';
import {
  BLOCKED_SIGNIN_TTL_MS,
  BLOCKED_WARNING_MS,
  BOT_QUESTION_ESCALATION_MS,
  SPONSOR_REQUEST_TTL_MS,
  botAccountRoleRefusal,
  botActorLabel,
  botBlockedSentence,
  botDeviceRefusal,
  botHandleRefusal,
  botQuestionAudience,
  botRoleChoices,
  botRoleRefusal,
  botSignInRefusal,
  botSignInStage,
  clientSecretNeedsStepUp,
  clientSecretRefusal,
  defaultBotEmail,
  handleFor,
  handleDeciders,
  sponsorApprovalRefusal,
  sponsorDecisionRefusal,
  sponsorlessRefusal,
  sponsorUseLine,
  sponsorLapse,
  sponsorRefusal,
  sponsorRequestState,
  whyManageBot,
  type BotRoleEditor,
  type BotSubject,
  type ClientSecretChange,
  type SponsorRequest,
} from '@gitspace/protocol/bots';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';

const DAY = 24 * 60 * 60_000;
const release: BotSubject = { name: 'Release bot', sponsor: { principalId: 'theo', name: 'Theo' } };
const blocked: BotSubject = { name: 'Triage bot', sponsor: null };

describe('bot handles', () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    ['', 'Give it a handle'],
    ['Release-bot', 'Lowercase letters, digits and hyphens only'],
    ['release_bot', 'Lowercase letters, digits and hyphens only'],
    ['release', 'Start with a letter and end in “-bot”, like release-bot'],
    ['9-bot', 'Start with a letter and end in “-bot”, like release-bot'],
    ['-bot', 'Start with a letter and end in “-bot”, like release-bot'],
    [`${'a'.repeat(28)}-bot`, null],
    [`${'a'.repeat(29)}-bot`, 'At most 32 characters'],
    ['deps-bot', 'deps-bot is taken: pick another'],
    ['release-bot', null],
  ];
  it.each(cases)('%p → %p', (handle, expected) => {
    expect(botHandleRefusal(handle, ['deps-bot'])).toBe(expected);
  });

  it('suggests a handle from the name', () => {
    expect(handleFor('Release bot')).toBe('release-bot');
    expect(handleFor('  Deps ')).toBe('deps-bot');
    expect(handleFor('Support triage — bot!')).toBe('support-triage-bot');
    expect(handleFor('!!!')).toBe('');
  });

  it('seeds the commit email and reads actions with the sponsor', () => {
    expect(defaultBotEmail('release-bot', 'crumbco.gitspace.sh')).toBe('release-bot@bots.crumbco.gitspace.sh');
    expect(botActorLabel('Release bot', 'Theo')).toBe('Release bot (sponsored by Theo)');
    expect(botActorLabel('Triage bot', null)).toBe('Triage bot');
  });
});

describe('who manages a bot', () => {
  it('lets Owners and Admins, its sponsor among them, manage it', () => {
    expect(whyManageBot({ accountRole: 'owner' }, release)).toBeNull();
    expect(whyManageBot({ accountRole: 'admin' }, release)).toBeNull();
    expect(whyManageBot({ accountRole: 'admin' }, blocked)).toBeNull();
  });

  it('refuses a Member, naming the sponsor', () => {
    expect(whyManageBot({ accountRole: 'member' }, release)).toBe('Only Theo (its sponsor), Owners and Admins manage Release bot');
    expect(whyManageBot({ accountRole: 'member' }, blocked)).toBe('Only its sponsor, Owners and Admins manage Triage bot');
    expect(whyManageBot({ accountRole: null }, release)).not.toBeNull();
  });
});

describe('sponsors', () => {
  it('takes an Admin or Owner who has joined', () => {
    expect(sponsorRefusal({ name: 'Theo', kind: 'person', accountRole: 'admin', status: 'active' })).toBeNull();
    expect(sponsorRefusal({ name: 'Maya', kind: 'person', accountRole: 'owner', status: 'active' })).toBeNull();
  });

  it('refuses a Member, an invited person, a bot and GitSpace', () => {
    expect(sponsorRefusal({ name: 'Rina', kind: 'person', accountRole: 'member', status: 'active' })).toBe('A bot’s sponsor must be an Admin or Owner: Rina is a Member');
    expect(sponsorRefusal({ name: 'Jules', kind: 'person', accountRole: 'admin', status: 'invited' })).toBe('Jules hasn’t joined yet, so can’t sponsor a bot');
    expect(sponsorRefusal({ name: 'Deps bot', kind: 'bot', accountRole: 'member', status: 'active' })).toBe('A bot’s sponsor is a person: Deps bot isn’t one');
    expect(sponsorRefusal({ name: 'GitSpace', kind: 'system', accountRole: 'owner', status: 'active' })).toBe('A bot’s sponsor is a person: GitSpace isn’t one');
  });

  it('blocks a sponsor’s bots when they leave or lose Admin', () => {
    expect(sponsorLapse('removed')).toBe('left');
    expect(sponsorLapse('member')).toBe('lost Admin');
    expect(sponsorLapse('admin')).toBeNull();
    expect(sponsorLapse('owner')).toBeNull();
  });
});

describe('a bot’s roles', () => {
  it('keeps its account role at Member', () => {
    expect(botAccountRoleRefusal('member')).toBeNull();
    expect(botAccountRoleRefusal('admin')).toBe('A bot’s account role is Member, never more');
    expect(botAccountRoleRefusal('owner')).toBe('A bot’s account role is Member, never more');
  });

  it('gives project roles within the editor’s own', () => {
    const lead: BotRoleEditor = { accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.lead };
    expect(botRoleRefusal(lead, 'Crumb', DEFAULT_PROJECT_ROLES.engineer)).toBeNull();
    expect(botRoleRefusal(lead, 'Crumb', DEFAULT_PROJECT_ROLES.lead)).toBeNull();
    const admin: BotRoleEditor = { accountRole: 'admin', projectRole: DEFAULT_PROJECT_ROLES.engineer };
    expect(botRoleRefusal(admin, 'Crumb', DEFAULT_PROJECT_ROLES.contributor)).toBeNull();
    expect(botRoleRefusal(admin, 'Crumb', DEFAULT_PROJECT_ROLES.lead)).toBe('Lead is above your own project role in Crumb (Engineer): you give a bot roles within your own');
    expect(botRoleChoices(admin, 'Crumb', [DEFAULT_PROJECT_ROLES.viewer, DEFAULT_PROJECT_ROLES.designer, DEFAULT_PROJECT_ROLES.lead]).map((choice) => [choice.role.id, choice.refused === null]))
      .toEqual([['viewer', true], ['designer', true], ['lead', false]]);
  });

  it('refuses someone who doesn’t manage the project’s members', () => {
    expect(botRoleRefusal({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb', DEFAULT_PROJECT_ROLES.viewer)).toBe("Your project role in Crumb (Engineer) can't manage members");
    expect(botRoleRefusal({ accountRole: 'admin', projectRole: null }, 'Crumb', DEFAULT_PROJECT_ROLES.viewer)).toBe('You’re not a member of Crumb: join it first');
    expect(botRoleChoices({ accountRole: 'member', projectRole: null }, 'Crumb', [DEFAULT_PROJECT_ROLES.viewer])[0]?.refused).toBe('You’re not a member of Crumb');
  });
});

describe('sign-ins', () => {
  it('lets a bot act only as an MCP client', () => {
    expect(botDeviceRefusal('client')).toBeNull();
    expect(botDeviceRefusal('browser')).toBe('A bot acts only over MCP: it has no passkey, so no browser, and no machine signs in as it');
    expect(botDeviceRefusal('machine')).not.toBeNull();
  });

  it('refuses a blocked bot’s sign-ins and expires them 30 days after, warning at 23', () => {
    expect(botSignInRefusal(release)).toBeNull();
    expect(botSignInRefusal(blocked)).toBe('Triage bot’s sign-ins are blocked until an Admin or Owner takes it over');
    expect(BLOCKED_SIGNIN_TTL_MS).toBe(30 * DAY);
    expect(BLOCKED_WARNING_MS).toBe(23 * DAY);
    expect(botSignInStage(null, 100 * DAY)).toBe('active');
    expect(botSignInStage(0, 23 * DAY - 1)).toBe('blocked');
    expect(botSignInStage(0, 23 * DAY)).toBe('expiring');
    expect(botSignInStage(0, 30 * DAY - 1)).toBe('expiring');
    expect(botSignInStage(0, 30 * DAY)).toBe('expired');
  });

  it('says why a bot is blocked', () => {
    expect(botBlockedSentence({ name: 'Triage bot', formerSponsor: 'Devon Hale', reason: 'left', expires: 'Dec 21' }))
      .toBe('Triage bot is blocked: its sponsor Devon Hale left the team. Its sign-ins are kept and refused; they expire Dec 21, 30 days after it was blocked, unless an Admin or Owner takes it over.');
    expect(botBlockedSentence({ name: 'Triage bot', formerSponsor: 'Devon Hale', reason: 'lost Admin', expires: 'Dec 21' })).toContain('its sponsor Devon Hale lost Admin.');
  });

  it('takes a passkey to create, widen or rotate a client secret, not to narrow or revoke one, and only from Owners and Admins', () => {
    const changes: readonly ClientSecretChange[] = ['create', 'widen', 'rotate', 'narrow', 'revoke'];
    expect(changes.filter(clientSecretNeedsStepUp)).toEqual(['create', 'widen', 'rotate']);
    expect(clientSecretRefusal('admin')).toBeNull();
    expect(clientSecretRefusal('owner')).toBeNull();
    expect(clientSecretRefusal('member')).toBe('Only Owners and Admins create client secrets');
  });
});

describe('sponsor approval per use', () => {
  const use = { ownerPrincipal: 'release-bot', name: 'NPM_PUBLISH_TOKEN', runKey: 'run-1' };
  const request = (state: SponsorRequest['state'], over: Partial<SponsorRequest> = {}): SponsorRequest => ({ ...use, state, requestedAt: 0, reason: null, ...over });
  const refusal = (value: SponsorRequest | null, now = 0) => sponsorApprovalRefusal({ request: value, use, sponsor: 'Theo', now });

  it('covers the one use it was approved for', () => {
    expect(refusal(request('approved'))).toBeNull();
    expect(refusal(request('approved', { runKey: 'run-2' }))).toBe('NPM_PUBLISH_TOKEN reaches this use only once Theo approves it with a passkey');
    expect(refusal(request('approved', { name: 'OTHER' }))).not.toBeNull();
    expect(refusal(request('approved', { ownerPrincipal: 'deps-bot' }))).not.toBeNull();
    expect(refusal(null)).toBe('NPM_PUBLISH_TOKEN reaches this use only once Theo approves it with a passkey');
  });

  it('waits an hour, then the use goes without it; a denial says why', () => {
    expect(SPONSOR_REQUEST_TTL_MS).toBe(60 * 60_000);
    expect(refusal(request('open'), SPONSOR_REQUEST_TTL_MS - 1)).toBe('NPM_PUBLISH_TOKEN is waiting for Theo’s approval');
    expect(sponsorRequestState(request('open'), SPONSOR_REQUEST_TTL_MS)).toBe('expired');
    expect(refusal(request('open'), SPONSOR_REQUEST_TTL_MS)).toBe('Theo didn’t approve NPM_PUBLISH_TOKEN within an hour, so this use goes without it');
    expect(sponsorRequestState(request('approved'), 10 * SPONSOR_REQUEST_TTL_MS)).toBe('approved');
    expect(refusal(request('denied'))).toBe('Theo denied NPM_PUBLISH_TOKEN for this use');
    expect(refusal(request('denied', { reason: 'not before the freeze lifts' }))).toBe('Theo denied NPM_PUBLISH_TOKEN for this use: not before the freeze lifts');
  });

  it('is decided by the bot’s current sponsor only, and a blocked bot has none', () => {
    expect(sponsorDecisionRefusal(release, 'theo')).toBeNull();
    expect(sponsorDecisionRefusal(release, 'maya')).toBe('Only Theo (its sponsor) approves Release bot’s use of its own secrets');
    expect(sponsorDecisionRefusal({ name: 'Release bot', sponsor: null }, 'theo')).toBe('Release bot is blocked: it has no sponsor to approve its secrets, until an Admin or Owner takes it over');
    expect(sponsorlessRefusal('Release bot', 'NPM_PUBLISH_TOKEN')).toBe('Release bot is blocked: it has no sponsor to approve NPM_PUBLISH_TOKEN, until an Admin or Owner takes it over');
  });

  it('names the use', () => {
    expect(sponsorUseLine({ kind: 'command', label: 'setup' })).toBe('command setup');
    expect(sponsorUseLine({ kind: 'script', label: 'publish v2' })).toBe('script publish v2');
    expect(sponsorUseLine({ kind: 'connection', label: 'Linear' })).toBe('MCP binding Linear');
  });
});

describe('questions in a workspace bots hold', () => {
  it('go to the bot’s session and sponsor at once, and to the Leads after 30 minutes', () => {
    expect(BOT_QUESTION_ESCALATION_MS).toBe(30 * 60_000);
    expect(botQuestionAudience(0, BOT_QUESTION_ESCALATION_MS - 1)).toEqual(['session', 'sponsor']);
    expect(botQuestionAudience(0, BOT_QUESTION_ESCALATION_MS)).toEqual(['session', 'sponsor', 'leads']);
  });
});

describe('handle requests in a workspace a bot holds', () => {
  it('go to the bot’s sponsor in its place, once each; a blocked bot’s go to no one', () => {
    const sponsors = new Map([['bot-release', 'theo'], ['bot-deps', 'theo'], ['bot-blocked', null]]);
    expect(handleDeciders(['rina', 'bot-release', 'bot-deps'], sponsors)).toEqual(['rina', 'theo']);
    expect(handleDeciders(['bot-blocked'], sponsors)).toEqual([]);
    expect(handleDeciders(['rina'], new Map())).toEqual(['rina']);
  });
});
