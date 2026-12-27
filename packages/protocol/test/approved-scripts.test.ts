import { describe, expect, it } from 'bun:test';
import {
  ScriptDeclarationSchema,
  ScriptInputSchema,
  approverSecretRefusal,
  inputRefusal,
  pickVersion,
  resolveByName,
  revokeRefusal,
  scopeChangeRefusal,
  scopeRoleRefusal,
  scriptContentHash,
  scriptDeclarationRefusal,
  scriptVersionHash,
  undeclaredVariables,
  ScriptManifestSchema,
  unlockRefusal,
  widerScope,
  type ApprovedScript,
  type ScriptDecider,
  type ScriptDeclaration,
  type ScriptInput,
  type ScriptScope,
  type ScriptScopeKind,
  type ScriptSecretView,
  type ScriptVersion,
} from '@gitspace/protocol/approved-scripts';
import type { SecretActor, SecretNames, SecretRule } from '@gitspace/protocol/secret-rules';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';

const names: SecretNames = {
  person: (id) => ({ sam: 'Sam', theo: 'Theo', maya: 'Maya', 'deps-bot': 'Deps bot' }[id] ?? id),
  project: (id) => ({ crumb: 'Crumb' }[id] ?? id),
  projectRole: (id) => ({ lead: 'Lead', engineer: 'Engineer', designer: 'Designer' }[id] ?? id),
};

const declaration: ScriptDeclaration = {
  body: 'psql "$DATABASE_URL" -f db/seed/${FIXTURES}.sql\nbun scripts/figma.ts --page "$PAGE_ID" --otp "$(gitspace prompt OTP)"',
  manifest: {
    secrets: ['DATABASE_URL'],
    inputs: [
      { name: 'FIXTURES', kind: 'enum', values: ['tickets', 'holds'] },
      { name: 'PAGE_ID', kind: 'pattern', pattern: '[0-9]+:[0-9]+', example: '12:345' },
    ],
    prompts: [{ name: 'OTP', label: 'Staging one-time password', kind: 'password', answeredBy: 'scope' }],
    network: ['staging-db.crumbco.internal:5432'],
    profile: 'web',
  },
};

describe('hashes', () => {
  it('the content hash is the lifecycle executionHash of a script', async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`script\n${declaration.body}`)));
    expect(await scriptContentHash(declaration.body)).toBe(`sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`);
  });

  const changes: ReadonlyArray<readonly [string, ScriptDeclaration]> = [
    ['body', { ...declaration, body: `${declaration.body}\n` }],
    ['secrets', { ...declaration, manifest: { ...declaration.manifest, secrets: ['STAGING_DB'] } }],
    ['inputs', { ...declaration, manifest: { ...declaration.manifest, inputs: [{ name: 'FIXTURES', kind: 'enum', values: ['tickets'] }] } }],
    ['prompts', { ...declaration, manifest: { ...declaration.manifest, prompts: [] } }],
    ['network', { ...declaration, manifest: { ...declaration.manifest, network: ['api.figma.com'] } }],
    ['profile', { ...declaration, manifest: { ...declaration.manifest, profile: null } }],
    ['unlocks', { ...declaration, manifest: { ...declaration.manifest, unlocks: [{ name: 'AWS', variables: ['AWS_SESSION_TOKEN'], until: 'AWS_CREDENTIAL_EXPIRATION' }] } }],
  ];
  for (const [field, changed] of changes) {
    it(`the version hash changes with ${field}`, async () => {
      expect(await scriptVersionHash(changed)).not.toBe(await scriptVersionHash(declaration));
    });
  }

  it('a manifest change keeps the content hash; key order changes neither', async () => {
    const reordered: ScriptDeclaration = { manifest: { profile: 'web', network: declaration.manifest.network, prompts: declaration.manifest.prompts, inputs: declaration.manifest.inputs, secrets: declaration.manifest.secrets }, body: declaration.body };
    expect(await scriptVersionHash(reordered)).toBe(await scriptVersionHash(declaration));
    expect(await scriptContentHash(declaration.body)).toBe(await scriptContentHash(declaration.body));
  });
});

describe('declaration', () => {
  it('accepts the example declaration and finds no undeclared variable', () => {
    expect(ScriptDeclarationSchema.safeParse(declaration).success).toBe(true);
    expect(undeclaredVariables(declaration)).toEqual([]);
  });

  it('unlocks a login only with the variables it names, none that changes every command, and only once it asks somebody', () => {
    const aws = { name: 'AWS', variables: ['AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN'], until: 'AWS_CREDENTIAL_EXPIRATION' };
    const parse = (unlock: object) => ScriptManifestSchema.safeParse({ ...declaration.manifest, unlocks: [unlock] });
    expect(parse(aws).data?.unlocks).toEqual([aws]);
    for (const name of ['PATH', 'BASH_ENV', 'TMPDIR', 'EDITOR', 'VISUAL', 'PAGER', 'AWS_PAGER', 'BROWSER', 'LD_PRELOAD', 'NODE_OPTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'AWS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'AWS_CONFIG_FILE', 'GIT_SSH_COMMAND', 'GITSPACE_GIT_PERSON', 'GH_TOKEN', 'https_proxy']) expect([name, parse({ ...aws, variables: [name] }).success]).toEqual([name, false]);
    for (const name of ['AWS_REGION', 'AWS_DEFAULT_REGION', 'CLOUDFLARE_API_TOKEN', 'NPM_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN']) expect([name, parse({ ...aws, variables: [name] }).success]).toEqual([name, true]);
    for (const twice of [{ ...aws, until: 'AWS_SESSION_TOKEN' }, { ...aws, name: 'OTP' }, { ...aws, variables: [] }]) expect(parse(twice).success).toBe(false);
    const manifest = { ...declaration.manifest, unlocks: [aws] };
    expect(unlockRefusal('aws-login', manifest)).toBeNull();
    expect(unlockRefusal('aws-login', { ...manifest, prompts: [] })).toBe('aws-login unlocks AWS but asks nobody. Add a prompt the person answers.');
  });
  it('names an undeclared $X', () => {
    expect(undeclaredVariables({ ...declaration, body: `${declaration.body}\necho "$X" \${HOME}` })).toEqual(['X']);
  });

  const freeText: ReadonlyArray<readonly [string, unknown]> = [
    ['a text kind', { name: 'MESSAGE', kind: 'text' }],
    ['.*', { name: 'MESSAGE', kind: 'pattern', pattern: '.*', example: 'hi' }],
    ['[^/]+', { name: 'MESSAGE', kind: 'pattern', pattern: '[^/]+', example: 'hi' }],
    ['an example outside the pattern', { name: 'PAGE_ID', kind: 'pattern', pattern: '[0-9]+', example: 'x' }],
    ['an invalid pattern', { name: 'PAGE_ID', kind: 'pattern', pattern: '[0-9', example: '1' }],
  ];
  for (const [label, input] of freeText) {
    it(`refuses ${label}`, () => {
      expect(ScriptInputSchema.safeParse(input).success).toBe(false);
    });
  }
  it('refuses a name declared twice', () => {
    expect(ScriptDeclarationSchema.safeParse({ ...declaration, manifest: { ...declaration.manifest, secrets: ['FIXTURES'] } }).success).toBe(false);
  });

  /** The refusal for `declaration` with `manifest` changed. */
  const refusal = (manifest: Partial<ScriptDeclaration['manifest']>) => {
    const parsed = ScriptDeclarationSchema.safeParse({ ...declaration, manifest: { ...declaration.manifest, ...manifest } });
    if (parsed.success) throw new Error('The declaration was accepted');
    return scriptDeclarationRefusal(parsed.error);
  };
  it('names the field a refused name is in, as the script tool names it, and the name rule', () => {
    const rule = 'must be UPPER_SNAKE_CASE: a capital letter, then capital letters, digits and underscores';
    expect(refusal({ secrets: ['database_url'] })).toBe(`The script is invalid at secrets[0]: ${rule}`);
    expect(refusal({ inputs: [{ name: 'fixtures', kind: 'enum', values: ['tickets'] }] })).toBe(`The script is invalid at inputs[0].name: ${rule}`);
    expect(refusal({ prompts: [{ name: 'Otp', label: 'One-time password', kind: 'password', answeredBy: 'scope' }] })).toBe(`The script is invalid at prompts[0].name: ${rule}`);
    expect(refusal({ secrets: ['FIXTURES'] })).toBe('The script is invalid: FIXTURES is declared twice');
  });
});

describe('inputRefusal', () => {
  const inputs: readonly ScriptInput[] = declaration.manifest.inputs;
  const cases: ReadonlyArray<readonly [Readonly<Record<string, string>>, string | null]> = [
    [{ FIXTURES: 'tickets', PAGE_ID: '12:345' }, null],
    [{ FIXTURES: 'tickets', PAGE_ID: '12:345;rm' }, 'PAGE_ID must match [0-9]+:[0-9]+, like 12:345'],
    [{ FIXTURES: 'tickets', PAGE_ID: 'x12:345' }, 'PAGE_ID must match [0-9]+:[0-9]+, like 12:345'],
    [{ FIXTURES: 'all', PAGE_ID: '12:345' }, 'FIXTURES must be one of tickets, holds'],
    [{ PAGE_ID: '12:345' }, 'FIXTURES is required'],
    [{ FIXTURES: 'tickets', PAGE_ID: '12:345', EXTRA: 'x' }, 'EXTRA isn’t an input of this script'],
  ];
  for (const [values, reason] of cases) {
    it(`${JSON.stringify(values)} → ${reason ?? 'valid'}`, () => {
      expect(inputRefusal(inputs, values)).toBe(reason);
    });
  }
});

const version = (n: number, state: ScriptVersion['state']): ScriptVersion => ({ n, state, contentHash: `c${n}`, versionHash: `v${n}` });

describe('scopes and resolution', () => {
  const personal: ApprovedScript = { id: 'p', name: 'seed', scope: { kind: 'personal', principalId: 'sam' }, revoked: false, versions: [version(1, 'approved')] };
  const project: ApprovedScript = { id: 'j', name: 'seed', scope: { kind: 'project', projectId: 'crumb' }, revoked: false, versions: [version(1, 'approved')] };
  const team: ApprovedScript = { id: 't', name: 'seed', scope: { kind: 'team' }, revoked: false, versions: [version(1, 'approved')] };
  const all = [team, project, personal];
  const winner = (scripts: readonly ApprovedScript[], personalPrincipalId: string | null, projectId = 'crumb'): string | null => {
    const resolved = resolveByName(scripts, { projectId, personalPrincipalId }, { name: 'seed' });
    return resolved.ok ? resolved.script.id : null;
  };

  it('resolves personal → project → team', () => {
    expect(winner(all, 'sam')).toBe('p');
    expect(winner(all, null)).toBe('j');
    expect(winner(all, 'theo')).toBe('j');
    expect(winner(all, null, 'ledger')).toBe('t');
    expect(winner([team, project, { ...personal, revoked: true }], 'sam')).toBe('j');
    expect(winner([], 'sam')).toBeNull();
  });

  it('an explicit scope picks that one', () => {
    const resolved = resolveByName(all, { projectId: 'crumb', personalPrincipalId: 'sam' }, { name: 'seed', scope: 'team' });
    expect(resolved.ok && resolved.script.id).toBe('t');
  });

  it('runs the newest approved version unless one is named', () => {
    const script: ApprovedScript = { ...project, versions: [version(1, 'approved'), version(3, 'approved'), version(4, 'pending'), version(2, 'revoked')] };
    expect(pickVersion(script)?.n).toBe(3);
    expect(pickVersion(script, 1)?.n).toBe(1);
    expect(pickVersion(script, 2)).toBeNull();
    expect(pickVersion(script, 4)).toBeNull();
    const named = resolveByName([script], { projectId: 'crumb', personalPrincipalId: null }, { name: 'seed', version: 2 });
    expect(named).toEqual({ ok: false, reason: 'seed v2 isn’t approved' });
  });

  it('a scope is fixed once a version is approved', () => {
    const pending: ApprovedScript = { ...project, versions: [version(1, 'pending')] };
    expect(scopeChangeRefusal(pending, { kind: 'team' })).toBeNull();
    expect(scopeChangeRefusal(project, { kind: 'team' })).toContain('fixed once a version is approved');
    expect(scopeChangeRefusal({ ...project, versions: [version(1, 'revoked')] }, { kind: 'team' })).toContain('fixed');
    expect(scopeChangeRefusal(project, { kind: 'project', projectId: 'crumb' })).toBeNull();
  });
});

describe('approverSecretRefusal', () => {
  const leadsAndEngineers: SecretRule = {
    accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false,
  };
  const sponsorRule: SecretRule = { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'sponsor' }, shellForbidden: false };
  const views: Readonly<Record<string, ScriptSecretView>> = {
    DATABASE_URL: { secret: { scope: 'project', scopeId: 'crumb', name: 'DATABASE_URL', kind: 'secret' }, rule: leadsAndEngineers },
    PUBLISH_TOKEN: { secret: { scope: 'personal', scopeId: 'deps-bot', name: 'PUBLISH_TOKEN', kind: 'token', ownerKind: 'bot' }, rule: sponsorRule, sponsor: 'maya' },
    DEPLOY_TOKEN: { secret: { scope: 'personal', scopeId: 'deps-bot', name: 'DEPLOY_TOKEN', kind: 'token', ownerKind: 'bot' }, rule: { ...sponsorRule, whileHolding: true, delivery: { kind: 'scripts' } }, sponsor: 'maya' },
  };
  const actor = (principalId: string, projectRole: string | null): SecretActor => ({ principalId, kind: 'person', accountRole: 'member', projectRole, holding: false, device: 'browser' });
  const refusal = (decider: SecretActor, secrets: readonly string[]): string | null => approverSecretRefusal({
    secrets, decider, projectId: 'crumb', names, view: (name) => views[name] ?? null,
  });

  it('refuses a Designer with the secret named, and allows a Lead and an Engineer who aren’t holding', () => {
    expect(refusal(actor('sam', 'designer'), ['DATABASE_URL'])).toBe('DATABASE_URL is for Leads and Engineers in Crumb; Sam is Designer in Crumb, so can’t approve a script that uses it');
    expect(refusal(actor('theo', 'lead'), ['DATABASE_URL'])).toBeNull();
    expect(refusal(actor('theo', 'engineer'), ['DATABASE_URL'])).toBeNull();
  });

  it('a sponsor-delivered bot secret is approvable only by the sponsor', () => {
    expect(refusal(actor('maya', 'lead'), ['PUBLISH_TOKEN'])).toBeNull();
    expect(refusal(actor('theo', 'lead'), ['PUBLISH_TOKEN'])).toBe('PUBLISH_TOKEN is Deps bot’s own; only its sponsor approves a script that uses it');
  });

  it('a bot’s own secret given only to approved scripts is approvable only by its sponsor', () => {
    expect(refusal(actor('maya', 'lead'), ['DEPLOY_TOKEN'])).toBeNull();
    expect(refusal(actor('theo', 'lead'), ['DEPLOY_TOKEN'])).toBe('DEPLOY_TOKEN is Deps bot’s own; only its sponsor approves a script that uses it');
  });

  it('refuses a secret that isn’t set', () => {
    expect(refusal(actor('theo', 'lead'), ['MISSING'])).toBe('MISSING isn’t set for Crumb, so nobody can approve a script that uses it');
  });
});

describe('who decides a scope', () => {
  const decider = (change: Partial<ScriptDecider> = {}): ScriptDecider => ({ principalId: 'sam', kind: 'person', accountRole: 'member', projectActions: null, personalFor: null, ...change });
  it('lets a holder decide for themselves, a project’s Leads and every Owner and Admin for the project, Owners and Admins for the team, and no bot', () => {
    const cases: ReadonlyArray<readonly [string, ScriptDecider, ScriptScopeKind, string | null]> = [
      ['a holder for themselves', decider({ personalFor: 'sam' }), 'personal', null],
      ['a non-holder for themselves', decider(), 'personal', 'Only a holder of the workspace, or a bot holder’s sponsor, approves a script for themselves'],
      ['a Lead for the project', decider({ projectActions: [...DEFAULT_PROJECT_ROLES.lead.allowed] }), 'project', null],
      ['an Engineer for the project', decider({ projectActions: [...DEFAULT_PROJECT_ROLES.engineer.allowed] }), 'project', 'Only Crumb’s Leads, and Owners and Admins, approve for the project'],
      ['an Admin outside the project for it', decider({ accountRole: 'admin' }), 'project', null],
      ['a Lead for the team', decider({ projectActions: [...DEFAULT_PROJECT_ROLES.lead.allowed] }), 'team', 'Only Owners and Admins approve for the team'],
      ['an Admin for the team', decider({ accountRole: 'admin' }), 'team', null],
      ['a bot', decider({ kind: 'bot', personalFor: 'sam', accountRole: 'admin' }), 'team', 'Bots never approve scripts'],
    ];
    for (const [name, who, scope, expected] of cases) expect([name, scopeRoleRefusal(who, scope, 'Crumb')]).toEqual([name, expected]);
  });
  it('lets a personal script’s owner or their bot’s sponsor revoke it, and a scope’s deciders the rest', () => {
    const scope: ScriptScope = { kind: 'personal', principalId: 'release-bot' };
    expect(revokeRefusal({ decider: decider({ principalId: 'theo' }), scope, sponsor: 'theo', owner: 'release-bot', projectName: 'Crumb' })).toBeNull();
    expect(revokeRefusal({ decider: decider({ accountRole: 'admin' }), scope, sponsor: 'theo', owner: 'release-bot', projectName: 'Crumb' })).toBe('Only release-bot revokes or edits their own script');
    expect(revokeRefusal({ decider: decider(), scope: { kind: 'team' }, sponsor: null, owner: '', projectName: 'Crumb' })).toBe('Only Owners and Admins approve for the team');
  });
  it('promotes only to a wider scope', () => {
    expect([widerScope('team', 'project'), widerScope('project', 'personal'), widerScope('personal', 'project'), widerScope('project', 'project')]).toEqual([true, true, false, false]);
  });
});
