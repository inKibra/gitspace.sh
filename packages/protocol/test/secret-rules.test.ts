import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import {
  DELIVERY_KINDS,
  SecretRuleSchema,
  askRule,
  botSecretRule,
  legacyRule,
  narrowRule,
  offeredDeliveries,
  ruleLine,
  ruleRefusal,
  secretRefusal,
  secretRuleSubject,
  ruleAdmits,
  shellDelivery,
  shellMinutes,
  turnedOn,
  withShellForbidden,
  type Delivery,
  type DeliveryKind,
  type SecretActor,
  type SecretNames,
  type SecretRule,
  type SecretSubject,
  type SecretUse,
} from '@gitspace/protocol/secret-rules';

const names: SecretNames = {
  person: (id) => ({ rina: 'Rina', maya: 'Maya', 'deploy-bot': 'Deploy bot' }[id] ?? id),
  project: (id) => ({ crumb: 'Crumb', ledger: 'Ledger' }[id] ?? id),
  projectRole: (id) => ({ lead: 'Lead', engineer: 'Engineer', designer: 'Designer', viewer: 'Viewer' }[id] ?? id),
};
const ROLE_IDS = ['lead', 'engineer', 'designer', 'viewer'];

const team: SecretSubject = { scope: 'team', scopeId: '', name: 'STRIPE_KEY', kind: 'secret' };
const project: SecretSubject = { scope: 'project', scopeId: 'crumb', name: 'STAGING_LOGIN', kind: 'login' };
const own: SecretSubject = { scope: 'personal', scopeId: 'rina', name: 'NPM_TOKEN', kind: 'token', ownerKind: 'person' };
const botOwn: SecretSubject = { scope: 'personal', scopeId: 'deploy-bot', name: 'PUBLISH_TOKEN', kind: 'token', ownerKind: 'bot' };
const value: SecretSubject = { scope: 'project', scopeId: 'crumb', name: 'AWS_REGION', kind: 'value' };

const DELIVERIES: Readonly<Record<DeliveryKind, Delivery>> = {
  scripts: { kind: 'scripts' },
  shell: { kind: 'shell', minutes: 20 },
  autofill: { kind: 'autofill', origins: ['staging.crumb.example'] },
  sponsor: { kind: 'sponsor' },
};
function rule(delivery: Delivery, overrides: Partial<SecretRule> = {}): SecretRule {
  return { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }], whileHolding: true, delivery, shellForbidden: false, ...overrides };
}
const engineer: SecretActor = { principalId: 'maya', kind: 'person', accountRole: 'member', projectRole: 'engineer', holding: true, device: 'browser' };
const USES: Readonly<Record<SecretUse['channel'], SecretUse>> = {
  script: { channel: 'script', projectId: 'crumb', place: 'workspace' },
  connection: { channel: 'connection', projectId: 'crumb', place: 'workspace', team: false },
  autofill: { channel: 'autofill', projectId: 'crumb', place: 'workspace', origin: 'staging.crumb.example' },
  shell: { channel: 'shell', projectId: 'crumb', place: 'workspace', minutes: 20 },
};
const CHANNELS = ['script', 'connection', 'autofill', 'shell'] as const;

describe('delivery by channel', () => {
  // Scripts get it under every delivery (sponsor only once approved); the connection under every delivery; autofill
  // and the shell only under their own delivery.
  const expected: Readonly<Record<DeliveryKind, Readonly<Record<SecretUse['channel'], boolean>>>> = {
    scripts: { script: true, connection: true, autofill: false, shell: false },
    shell: { script: true, connection: true, autofill: false, shell: true },
    autofill: { script: true, connection: true, autofill: true, shell: false },
    // A sponsor rule answers who and where; its sponsor's approval of each use is the account's to check.
    sponsor: { script: true, connection: true, autofill: false, shell: false },
  };
  for (const kind of DELIVERY_KINDS) {
    for (const channel of CHANNELS) {
      it(`${kind} → ${channel}: ${expected[kind][channel] ? 'delivered' : 'refused'}`, () => {
        const refusal = secretRefusal({ secret: project, rule: rule(DELIVERIES[kind]), actor: engineer, use: USES[channel], names });
        expect(refusal === null).toBe(expected[kind][channel]);
      });
    }
  }
  it('leaves a bot’s sponsor-delivered secret to the sponsor’s per-use approval: the rule passes its own bot', () => {
    expect(secretRefusal({ secret: botOwn, rule: rule(DELIVERIES.sponsor), actor: { ...engineer, principalId: 'deploy-bot', kind: 'bot' }, use: { channel: 'script', projectId: 'crumb', place: 'workspace' }, names })).toBeNull();
  });
  it('autofill only on a named site, and the shell only up to its minutes', () => {
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.autofill), actor: engineer, use: { channel: 'autofill', projectId: 'crumb', place: 'workspace', origin: 'evil.example' }, names }))
      .toBe('STAGING_LOGIN’s rule fills it only on staging.crumb.example, not evil.example');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.shell), actor: engineer, use: { channel: 'shell', projectId: 'crumb', place: 'workspace', minutes: 21 }, names }))
      .toBe('STAGING_LOGIN’s rule lets it be unlocked for 20 min at most');
  });
  it('a forbidden shell, a client device and a value never open a shell', () => {
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.shell, { shellForbidden: true }), actor: engineer, use: USES.shell, names })).toBe('An Admin forbade unlocking STAGING_LOGIN');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.shell), actor: { ...engineer, device: 'client' }, use: USES.shell, names })).toBe('STAGING_LOGIN is unlocked only in the browser, with a passkey');
    expect(secretRefusal({ secret: value, rule: rule(DELIVERIES.shell), actor: engineer, use: USES.shell, names })).toBe('AWS_REGION is plain env, not a secret: it isn’t unlocked');
  });
  it('while holding: refused to a non-holder, over a personal server too (its owner’s holding)', () => {
    const notHolding = { ...engineer, holding: false };
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: notHolding, use: USES.script, names, subject: 'Maya' }))
      .toBe('STAGING_LOGIN’s rule allows it only while holding the workspace, and Maya doesn’t hold it');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: notHolding, use: USES.connection, names, subject: 'Maya' }))
      .toBe('STAGING_LOGIN’s rule allows it only while holding the workspace, and Maya doesn’t hold it');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: engineer, use: USES.connection, names })).toBeNull();
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts, { whileHolding: false }), actor: notHolding, use: USES.script, names })).toBeNull();
  });
  it('a team server never takes a secret given only while holding, even when its maker holds', () => {
    const teamServer: SecretUse = { channel: 'connection', projectId: 'crumb', place: 'workspace', team: true };
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: engineer, use: teamServer, names }))
      .toBe('STAGING_LOGIN’s rule allows it only while holding the workspace, and a team server has no holder: it runs for every project that turns it on');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts, { whileHolding: false }), actor: { ...engineer, holding: false }, use: teamServer, names })).toBeNull();
  });
});

describe('a bot is never offered a shell', () => {
  const bot: SecretActor = { principalId: 'deploy-bot', kind: 'bot', accountRole: 'member', projectRole: 'engineer', holding: true, device: 'machine' };
  it('its own secret offers scripts and its sponsor, never a shell', () => {
    expect(offeredDeliveries(botOwn)).toEqual(['scripts', 'sponsor']);
    expect(ruleRefusal(botOwn, rule(DELIVERIES.shell))).toBe('A bot has no passkey, so it never unlocks PUBLISH_TOKEN');
    expect(botSecretRule().delivery).toEqual({ kind: 'scripts' });
  });
  for (const kind of DELIVERY_KINDS) {
    it(`under ${kind}, a bot's turn gets no shell and no autofill`, () => {
      expect(secretRefusal({ secret: project, rule: rule(DELIVERIES[kind]), actor: bot, use: USES.shell, names })).not.toBeNull();
      expect(secretRefusal({ secret: project, rule: rule(DELIVERIES[kind]), actor: bot, use: USES.autofill, names })).not.toBeNull();
    });
  }
  it('says why', () => {
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.shell), actor: bot, use: USES.shell, names })).toBe('A bot has no passkey, so it never unlocks STAGING_LOGIN');
  });
});

describe('offered deliveries and rule checks', () => {
  it('only a login or a secret is filled by the browser; only a bot’s own waits for a sponsor; a value has none', () => {
    expect(offeredDeliveries(project)).toEqual(['scripts', 'shell', 'autofill']);
    expect(offeredDeliveries(team)).toEqual(['scripts', 'shell', 'autofill']);
    expect(offeredDeliveries(own)).toEqual(['scripts', 'shell']);
    expect(offeredDeliveries(value)).toEqual([]);
  });
  it('refuses what is not offered, a forbidden shell and no roles', () => {
    expect(ruleRefusal(own, rule(DELIVERIES.autofill))).toBe('NPM_TOKEN isn’t a login or a secret: the browser fills only a sign-in form');
    expect(ruleRefusal(project, rule(DELIVERIES.sponsor))).toBe('Only a bot’s own secret waits for its sponsor’s approval');
    expect(ruleRefusal(project, rule(DELIVERIES.shell, { shellForbidden: true }))).toBe('Unlocking is forbidden for STAGING_LOGIN: pick approved scripts, or allow unlocking again');
    expect(ruleRefusal(project, rule(DELIVERIES.scripts, { projectRoles: [{ projectId: 'crumb', roles: [] }] }))).toBe('Pick at least one role: with none, nobody could use STAGING_LOGIN');
    expect(ruleRefusal(project, rule(DELIVERIES.autofill))).toBeNull();
  });
  it('the stored shape holds shells to 1 minute to 12 hours and sites to bare hosts', () => {
    for (const minutes of [1, 60, 61, 720]) {
      const delivery = shellDelivery(minutes);
      expect([minutes, SecretRuleSchema.parse(rule(delivery)).delivery, shellMinutes(delivery)]).toEqual([minutes, delivery, minutes]);
    }
    for (const minutes of [0, 721]) expect(SecretRuleSchema.safeParse(rule(shellDelivery(minutes))).success).toBe(false);
    expect(SecretRuleSchema.safeParse(rule({ kind: 'shell', minutes: 61 })).success).toBe(false);
    expect(SecretRuleSchema.safeParse(rule({ kind: 'autofill', origins: ['https://x.example/login'] })).success).toBe(false);
  });
  // The schema of releases before unlocks of up to 12 hours, which read a stored rule after a rollback.
  it('a former release reads a rule of 12 hours as one of 60 minutes', () => {
    const former = z.object({
      accountRoles: z.array(z.enum(['owner', 'admin', 'member'])),
      projectRoles: z.array(z.object({ projectId: z.string().min(1), roles: z.array(z.string().min(1)), applies: z.object({ base: z.boolean(), workspaces: z.boolean() }).optional() })),
      whileHolding: z.boolean(),
      delivery: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('scripts') }),
        z.object({ kind: z.literal('shell'), minutes: z.number().int().min(1).max(60) }),
        z.object({ kind: z.literal('autofill'), origins: z.array(z.string()).min(1) }),
        z.object({ kind: z.literal('sponsor') }),
      ]),
      shellForbidden: z.boolean(),
    });
    const stored = JSON.parse(JSON.stringify(rule(shellDelivery(720))));
    expect(stored.delivery).toEqual({ kind: 'shell', minutes: 60, longer: 720 });
    expect(former.parse(stored)).toEqual(rule({ kind: 'shell', minutes: 60 }));
  });
});

describe('Owners count as Admins', () => {
  const teamRule = rule(DELIVERIES.scripts, { accountRoles: ['admin'], projectRoles: [] });
  const outsider = (accountRole: SecretActor['accountRole']): SecretActor => ({ ...engineer, accountRole, projectRole: null });
  it('an Owner uses a secret whose rule names Admins; a Member does not', () => {
    expect(secretRefusal({ secret: team, rule: teamRule, actor: outsider('owner'), use: USES.script, names })).toBeNull();
    expect(secretRefusal({ secret: team, rule: teamRule, actor: outsider('admin'), use: USES.script, names })).toBeNull();
    expect(secretRefusal({ secret: team, rule: teamRule, actor: outsider('member'), use: USES.script, names })).not.toBeNull();
  });
  it('a rule naming Owners and Admins reads as Owners and Admins', () => {
    expect(ruleLine(team, { ...teamRule, accountRoles: ['owner', 'admin'], whileHolding: true }, names)).toBe('Owners and Admins · only while holding · only to approved scripts');
  });
});

describe('refusals name role and level', () => {
  it('the project role, when the rule names the project', () => {
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: { ...engineer, projectRole: 'designer' }, use: USES.script, names }))
      .toBe('Your project role in Crumb (Designer) can’t use STAGING_LOGIN: its rule allows Leads and Engineers in Crumb');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: { ...engineer, projectRole: 'viewer' }, use: USES.script, names, subject: 'Rina' }))
      .toBe('Rina’s project role in Crumb (Viewer) can’t use STAGING_LOGIN: its rule allows Leads and Engineers in Crumb');
    expect(secretRefusal({ secret: project, rule: rule(DELIVERIES.scripts), actor: { ...engineer, projectRole: null }, use: USES.script, names }))
      .toBe('You aren’t a member of Crumb, so can’t use STAGING_LOGIN: its rule allows Leads and Engineers in Crumb');
  });
  it('the account role, when it does not', () => {
    expect(secretRefusal({ secret: team, rule: rule(DELIVERIES.scripts, { accountRoles: ['owner', 'admin'], projectRoles: [] }), actor: engineer, use: USES.script, names }))
      .toBe('Your team role (Member) can’t use STRIPE_KEY: its rule allows Owners and Admins');
  });
  it('a person’s own secret is theirs alone', () => {
    expect(secretRefusal({ secret: own, rule: rule(DELIVERIES.shell, { projectRoles: [] }), actor: engineer, use: USES.script, names })).toBe('Only Rina uses their own NPM_TOKEN');
    expect(secretRefusal({ secret: own, rule: rule(DELIVERIES.shell, { projectRoles: [] }), actor: { ...engineer, principalId: 'rina' }, use: USES.shell, names })).toBeNull();
  });
});

describe('a holder narrows but cannot widen', () => {
  const bound = rule({ kind: 'shell', minutes: 20 });
  const cases: ReadonlyArray<readonly [string, SecretRule, string | null]> = [
    ['the same rule', bound, null],
    ['only to scripts', rule(DELIVERIES.scripts), null],
    ['a shorter shell', rule({ kind: 'shell', minutes: 5 }), null],
    ['fewer roles', rule(bound.delivery, { projectRoles: [{ projectId: 'crumb', roles: ['lead'] }] }), null],
    ['a longer shell', rule({ kind: 'shell', minutes: 30 }), 'Crumb’s rule allows 20 min at most: you can narrow it, not widen it'],
    ['one of hours', rule(shellDelivery(120)), 'Crumb’s rule allows 20 min at most: you can narrow it, not widen it'],
    ['autofill', rule(DELIVERIES.autofill), 'Crumb’s rule doesn’t have the browser fill it: you can narrow it, not widen it'],
    ['a sponsor', rule(DELIVERIES.sponsor), 'Crumb’s rule doesn’t wait for a sponsor: you can narrow it, not widen it'],
    ['another role', rule(bound.delivery, { projectRoles: [{ projectId: 'crumb', roles: ['lead', 'designer'] }] }), 'Crumb’s rule doesn’t let Designers in Crumb use it: you can narrow it, not widen it'],
    ['another project', rule(bound.delivery, { projectRoles: [{ projectId: 'ledger', roles: ['lead'] }] }), 'Crumb’s rule doesn’t let Leads in Ledger use it: you can narrow it, not widen it'],
    ['an account role', rule(bound.delivery, { accountRoles: ['member'] }), 'Crumb’s rule doesn’t let Members use it: you can narrow it, not widen it'],
    ['whoever holds', rule(bound.delivery, { whileHolding: false }), 'Crumb’s rule already requires holding the workspace'],
  ];
  for (const [label, next, refusal] of cases) {
    it(label, () => expect(narrowRule(bound, next, 'crumb', names)).toBe(refusal));
  }
  it('fewer sites, never another; a forbidden shell stays forbidden; a sponsor’s approval stays', () => {
    const fills = rule({ kind: 'autofill', origins: ['a.crumb.example', 'b.crumb.example'] });
    expect(narrowRule(fills, rule({ kind: 'autofill', origins: ['a.crumb.example'] }), 'crumb', names)).toBeNull();
    expect(narrowRule(fills, rule({ kind: 'autofill', origins: ['c.crumb.example'] }), 'crumb', names))
      .toBe('c.crumb.example: Crumb’s rule fills it only on a.crumb.example, b.crumb.example. You can narrow it, not widen it');
    expect(narrowRule({ ...bound, shellForbidden: true }, rule(DELIVERIES.scripts), 'crumb', names)).toBe('An Admin forbade unlocking it');
    expect(narrowRule(rule(DELIVERIES.sponsor), rule(DELIVERIES.scripts), 'crumb', names)).toBe('Crumb’s rule gives it to scripts only once its sponsor approves each use');
  });
  it('every delivery narrows to itself and to scripts, and widens to nothing else from scripts', () => {
    for (const kind of DELIVERY_KINDS) {
      expect(narrowRule(rule(DELIVERIES[kind]), rule(DELIVERIES[kind]), 'crumb', names)).toBeNull();
      if (kind !== 'scripts') expect(narrowRule(rule(DELIVERIES.scripts), rule(DELIVERIES[kind]), 'crumb', names)).not.toBeNull();
    }
  });
});

describe('legacyRule allows exactly today’s deliveries', () => {
  const legacy = legacyRule(team, { roleIds: ROLE_IDS, grants: [{ projectId: 'crumb', base: true, workspaces: true }, { projectId: 'ledger', base: true, workspaces: false }] });
  const anyone = (projectRole: string): SecretActor => ({ principalId: 'maya', kind: 'person', accountRole: 'member', projectRole, holding: false, device: 'machine' });
  for (const role of ROLE_IDS) {
    for (const channel of CHANNELS) {
      const today = channel === 'script' || channel === 'connection';
      it(`${role} in a granted project, ${channel}: ${today ? 'delivered' : 'refused'}`, () => {
        expect(secretRefusal({ secret: team, rule: legacy, actor: anyone(role), use: USES[channel], names }) === null).toBe(today);
      });
    }
  }
  it('not to a project it is not granted to, nor where a grant turned it off', () => {
    expect(secretRefusal({ secret: team, rule: legacy, actor: anyone('lead'), use: { ...USES.connection, projectId: 'other' }, names })).not.toBeNull();
    expect(secretRefusal({ secret: team, rule: legacy, actor: anyone('lead'), use: { channel: 'script', projectId: 'ledger', place: 'workspace' }, names }))
      .toBe('STRIPE_KEY doesn’t reach Ledger’s workspaces');
    expect(secretRefusal({ secret: team, rule: legacy, actor: anyone('lead'), use: { channel: 'script', projectId: 'ledger', place: 'base' }, names })).toBeNull();
  });
  it('a project secret reaches every role of its project; whoever holds; only to scripts', () => {
    const projectLegacy = legacyRule(project, { roleIds: ROLE_IDS, grants: [] });
    expect(projectLegacy).toEqual({ accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ROLE_IDS }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false });
    expect(ruleLine(project, projectLegacy, names)).toBe('Leads, Engineers, Designers and Viewers in Crumb · whoever holds · only to approved scripts');
  });
});

describe('the rules a bot’s secret and an ask start with', () => {
  it('a bot’s own goes only to scripts; an ask is for the roles that may hold a workspace, in a short shell', () => {
    expect(ruleLine(botOwn, botSecretRule(), names)).toBe('Only Deploy bot · only while holding · only to approved scripts');
    expect(ruleRefusal(botOwn, botSecretRule())).toBeNull();
    const ask = askRule('crumb', ['lead', 'engineer', 'designer']);
    expect(ruleLine(project, ask, names)).toBe('Leads, Engineers and Designers in Crumb · only while holding · unlocked with a passkey for up to 15 min');
    expect(ruleLine(value, ask, names)).toBe('Leads, Engineers and Designers in Crumb · only while holding · plain env, not secret');
  });
});

describe('turnedOn', () => {
  const on = { base: true, workspaces: true }, off = { base: false, workspaces: false };
  const rolesIn = (next: SecretRule, projectId: string) => next.projectRoles.find((entry) => entry.projectId === projectId)?.roles;
  const fresh = legacyRule(team, { roleIds: ROLE_IDS, grants: [] });
  const staff: SecretRule = { ...fresh, accountRoles: ['owner', 'admin'] };
  it('lets everyone in each project use one nobody has limited, also after it was off everywhere', () => {
    expect(ruleLine(team, fresh, names)).toBe('Everyone in each project it is turned on in · whoever holds · only to approved scripts');
    const crumb = turnedOn(fresh, 'crumb', on, ROLE_IDS);
    expect(crumb).toEqual(legacyRule(team, { roleIds: ROLE_IDS, grants: [{ projectId: 'crumb', base: true, workspaces: true }] }));
    expect(rolesIn(turnedOn(crumb, 'ovens', on, ROLE_IDS), 'ovens')).toEqual(ROLE_IDS);
    expect(rolesIn(turnedOn(turnedOn(crumb, 'crumb', off, ROLE_IDS), 'ovens', on, ROLE_IDS), 'ovens')).toEqual(ROLE_IDS);
    expect(turnedOn(fresh, 'crumb', off, ROLE_IDS)).toEqual(fresh);
  });
  it('gives a new project only the roles that may use a limited one in every project it is on in', () => {
    const differs = { ...staff, projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }, { projectId: 'ledger', roles: ['lead', 'viewer'] }] };
    expect(rolesIn(turnedOn(differs, 'ovens', on, ROLE_IDS), 'ovens')).toEqual(['lead']);
    expect(rolesIn(turnedOn(staff, 'ovens', on, ROLE_IDS), 'ovens')).toEqual([]);
    // One it is off in says nothing about the others.
    expect(rolesIn(turnedOn(turnedOn(differs, 'ledger', off, ROLE_IDS), 'ovens', on, ROLE_IDS), 'ovens')).toEqual(['lead', 'engineer']);
  });
  it('keeps a project’s roles while it is off, and says nobody there uses it', () => {
    const crumb = { ...staff, projectRoles: [{ projectId: 'crumb', roles: ['lead'] }] };
    const without = turnedOn(crumb, 'crumb', off, ROLE_IDS);
    expect(ruleLine(team, without, names)).toBe('Owners and Admins · whoever holds · only to approved scripts');
    expect(turnedOn(without, 'crumb', on, ROLE_IDS)).toEqual(crumb);
    expect(turnedOn(crumb, 'ovens', off, ROLE_IDS)).toEqual(crumb);
  });
  it('one matching role admits, an Owner as an Admin, and nobody by a role in another project', () => {
    const rule = { ...staff, accountRoles: ['admin' as const], projectRoles: [{ projectId: 'crumb', roles: ['engineer'] }] };
    const who = [['owner', null], ['member', 'engineer'], ['member', 'viewer'], ['member', null]] as const;
    expect(who.map(([accountRole, projectRole]) => ruleAdmits(rule, 'crumb', { accountRole, projectRole }))).toEqual([true, true, false, false]);
    expect(ruleAdmits(rule, 'ledger', { accountRole: 'member', projectRole: 'engineer' })).toBe(false);
  });
});

describe('rule procedures', () => {
  it('a stored team or project secret is a `secret`', () => {
    expect(secretRuleSubject({ scope: 'team', name: 'STRIPE_KEY' })).toEqual(team);
    expect(secretRuleSubject({ scope: 'project', projectId: 'crumb', name: 'DEPLOY_KEY' })).toEqual({ scope: 'project', scopeId: 'crumb', name: 'DEPLOY_KEY', kind: 'secret' });
  });
  it('forbidding a shell moves a shell delivery to scripts and keeps any other; allowing changes no delivery', () => {
    expect(withShellForbidden(rule(DELIVERIES.shell), true)).toEqual(rule(DELIVERIES.scripts, { shellForbidden: true }));
    expect(withShellForbidden(rule(DELIVERIES.autofill), true)).toEqual(rule(DELIVERIES.autofill, { shellForbidden: true }));
    expect(withShellForbidden(rule(DELIVERIES.scripts, { shellForbidden: true }), false)).toEqual(rule(DELIVERIES.scripts));
    for (const kind of DELIVERY_KINDS) expect(ruleRefusal(team, withShellForbidden(rule(DELIVERIES[kind]), true)) ?? '').not.toContain('Unlocking is forbidden');
  });
});
