// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOARD_GROUP_PARAM, BOARD_PROJECTS_PARAM, browserPluginsUrl, canonicalSettingsUrl, leaveProjectSettings, leaveSettings, navigateProductUrl, ownPageUrl, productPath, productRouteFromLocation, projectSettingsFromLocation, projectSettingsUrl, scriptApprovalFromPath, scriptApprovalUrl, setProductRoute, settingsAtMenu, settingsPageFromLocation, settingsUrl } from './routes.js';

describe('stable product routes', () => {
  it('maps every durable path to its application view', () => {
    expect(productPath('agent')).toBe('/');
    expect(productPath('board')).toBe('/board');
    expect(productPath('projects')).toBe('/projects');
    expect(productPath('machines')).toBe('/machines');
    expect(productRouteFromLocation({ pathname: '/machines', search: '' })).toBe('machines');
    expect(productPath('browsers')).toBe('/browsers');
    expect(productRouteFromLocation({ pathname: '/browsers', search: '' })).toBe('browsers');
    expect(productPath('usage')).toBe('/usage');
    expect(productRouteFromLocation({ pathname: '/usage/', search: '' })).toBe('usage');
    expect(productPath('automations')).toBe('/automations');
    expect(productPath('monitoring')).toBe('/monitoring');
    expect(productPath('settings')).toBe('/settings');
    expect(productRouteFromLocation({ pathname: '/automations/', search: '?for=project-a' })).toBe('automations');
  });

  it('leaves workspace selection behind when opening a global destination', () => {
    const url = setProductRoute(new URL('https://gitspace.test/?project=project-a&workspace=space-a&machine=machine-a&rpc=%2Frpc&view=settings'), 'projects');
    expect(url.pathname).toBe('/projects');
    expect(url.searchParams.has('project')).toBe(false);
    expect(url.searchParams.has('workspace')).toBe(false);
    expect(url.searchParams.get('machine')).toBe('machine-a');
    expect(url.searchParams.get('rpc')).toBe('/rpc');
    expect(url.searchParams.has('view')).toBe(false);
  });

  it('leaves the workspace behind on the board and in the Inbox, and their parameters elsewhere', () => {
    const board = setProductRoute(new URL('https://gitspace.test/?project=project-a&workspace=space-a'), 'board');
    expect(board.pathname).toBe('/board');
    expect(board.searchParams.has('project')).toBe(false);
    expect(board.searchParams.has('workspace')).toBe(false);
    const inbox = setProductRoute(new URL('https://gitspace.test/inbox?line=space-a'), 'inbox');
    expect(inbox.searchParams.get('line')).toBe('space-a');
    expect(setProductRoute(inbox, 'agent').searchParams.has('line')).toBe(false);
    board.searchParams.set(BOARD_GROUP_PARAM, 'phase');
    board.searchParams.set(BOARD_PROJECTS_PARAM, 'project-a');
    const list = setProductRoute(board, 'agent');
    expect(list.pathname).toBe('/');
    expect(list.searchParams.has(BOARD_GROUP_PARAM)).toBe(false);
    expect(list.searchParams.has(BOARD_PROJECTS_PARAM)).toBe(false);
  });

  it('keeps an explicitly selected workspace when opening its agent', () => {
    const url = setProductRoute(new URL('https://gitspace.test/projects?project=project-b&workspace=space-b'), 'agent');
    expect(url.pathname).toBe('/');
    expect(url.searchParams.get('project')).toBe('project-b');
    expect(url.searchParams.get('workspace')).toBe('space-b');
    expect(productRouteFromLocation({ pathname: '/unknown', search: '' })).toBe('agent');
  });
});

describe('Settings addresses', () => {
  const canonical = (href: string): string | null => canonicalSettingsUrl(new URL(href, 'https://gitspace.test'))?.href.replace('https://gitspace.test', '') ?? null;

  it('opens a page from its own address, Profile for none or an unknown one', () => {
    expect(productRouteFromLocation({ pathname: '/settings', search: '?page=machines' })).toBe('settings');
    expect(settingsPageFromLocation({ pathname: '/settings', search: '?page=machines' })).toBe('machines');
    expect(canonical('/settings?page=machines')).toBeNull();
    expect(settingsPageFromLocation({ pathname: '/settings', search: '?page=audit' })).toBe('audit');
    expect(settingsUrl('audit').search).toBe('?page=audit');
    expect(settingsPageFromLocation({ pathname: '/settings', search: '' })).toBe('profile');
    expect(canonical('/settings?page=nothing')).toBe('/settings?page=profile');
  });

  it('leads the pages Profile took in to their part of it, with what they were opened for', () => {
    expect(canonical('/settings?page=git')).toBe('/settings?page=profile&part=git');
    expect(canonical('/settings?section=git')).toBe('/settings?page=profile&part=git');
    expect(canonical('/settings?page=slack')).toBe('/settings?page=profile&part=slack');
    expect(canonical('/settings?page=git&github-sign-in=state-a')).toBe('/settings?page=profile&github-sign-in=state-a&part=git');
    expect(canonical('/settings?page=git&bot=b-release')).toBe('/settings?page=profile&bot=b-release&part=git');
    expect(canonical('/settings?page=profile&part=github')).toBeNull();
    // A Slack link, from a worker of either release.
    expect(canonical('/settings?page=slack&slack-link=token-a')).toBe('/settings?page=profile&slack-link=token-a&part=slack');
    expect(canonical('/settings?page=profile&slack-link=token-a')).toBe('/settings?page=profile&slack-link=token-a&part=slack');
  });

  it('has a menu of its own, which names no page and stays where it is', () => {
    expect(settingsUrl(null, new URL('https://gitspace.test/board?project=project-a')).href).toBe('https://gitspace.test/settings');
    expect(settingsUrl(null, new URL('https://gitspace.test/settings?page=profile&part=git')).href).toBe('https://gitspace.test/settings');
    expect(canonical('/settings')).toBeNull();
    const atMenu = (href: string) => settingsAtMenu(new URL(href, 'https://gitspace.test'));
    expect(['/settings', '/settings?project=project-a', '/settings?page=skills', '/settings?section=git', '/settings?slack-link=token-a', '/board'].map(atMenu)).toEqual([true, true, false, false, false, false]);
  });

  it('keeps the picked project from page to page, and forgets it outside Settings', () => {
    const audit = 'https://gitspace.test/settings?page=audit&for=riverbend';
    expect(settingsUrl('plugins', new URL(audit)).searchParams.get('for')).toBe('riverbend');
    expect(setProductRoute(new URL(audit), 'board').searchParams.has('for')).toBe(false);
    // Automations' own pick doesn't come along.
    expect(settingsUrl('plugins', new URL('https://gitspace.test/automations?for=riverbend')).searchParams.has('for')).toBe(false);
  });

  it('lands the old Inference, Plugins, Skills and Secrets addresses on their Settings page, with what they named', () => {
    expect(productRouteFromLocation({ pathname: '/plugins/', search: '?project=project-a' })).toBe('settings');
    expect(canonical('/inference?profile=client-a')).toBe('/settings?page=inference&item=client-a');
    expect(canonical('/inference?section=providers&profile=client-a')).toBe('/settings?page=inference&item=client-a&part=connections');
    expect(canonical('/settings?page=inference&tab=models')).toBe('/settings?page=inference&part=models');
    expect(canonical('/plugins?tab=browsers&manage=pairing-a')).toBe('/settings?manage=pairing-a&page=my-browsers');
    expect(canonical('/plugins/?project=project-a&workspace=space-a')).toBe('/settings?page=plugins');
    expect(canonical('/skills')).toBe('/settings?page=skills');
    expect(canonical('/secrets')).toBe('/settings?page=secrets');
  });

  it('opens a project’s former Plugins page on Plugins with the project picked, its Browsers tab on Browsers, a Member’s on their own', () => {
    expect(projectSettingsFromLocation(new URL('https://gitspace.test/settings?project=riverbend&page=plugins'))).toBeNull();
    expect(canonical('/settings?project=riverbend&page=plugins')).toBe('/settings?page=plugins&for=riverbend');
    expect(canonical('/settings?project=riverbend&page=plugins&tab=browsers')).toBe('/settings?page=browsers&for=riverbend');
    expect(ownPageUrl(new URL('https://gitspace.test/settings?page=plugins&for=riverbend'))?.search).toBe('?page=my-plugins&for=riverbend');
    expect(ownPageUrl(new URL('https://gitspace.test/settings?page=skills&item=recipe-style'))?.search).toBe('?page=my-skills&item=recipe-style');
  });

  it('opens the page an old Settings tab named, with GitHub’s callback outcome', () => {
    expect(canonical('/settings?section=github&github=installed')).toBe('/settings?github=installed&page=github');
    expect(canonical('/settings?section=connections')).toBe('/settings?page=passkeys');
    expect(canonical('/settings?section=hostnames')).toBe('/settings?page=domains');
    // The default machine is set on the machine.
    expect(canonical('/settings?page=defaults')).toBe('/settings?page=my-machines');
    expect(canonical('/settings?page=defaults&bot=b-release')).toBe('/settings?page=my-machines&bot=b-release');
    // Onboarding's inference step is no Settings page.
    expect(canonical('/settings?section=runtime-providers')).toBe('/settings?page=profile');
    expect(canonical('/?view=settings&machine=machine-a')).toBe('/settings?machine=machine-a&page=profile');
    expect(canonical('/board?group=phase')).toBeNull();
  });

  it('opens an old Team | Yours side as its You or Team page, and Plugins’ Browsers as You › Browsers', () => {
    expect(canonical('/settings?page=my-inference')).toBeNull();
    expect(canonical('/settings?page=inference&whose=yours')).toBe('/settings?page=my-inference');
    expect(canonical('/settings?page=secrets&whose=yours')).toBe('/settings?page=my-secrets');
    expect(canonical('/settings?page=approved-scripts&whose=yours')).toBe('/settings?page=my-scripts');
    expect(canonical('/settings?page=machines&whose=yours')).toBe('/settings?page=my-machines');
    expect(canonical('/settings?page=machines&whose=team')).toBe('/settings?page=machines');
    expect(settingsPageFromLocation({ pathname: '/settings', search: '?page=skills&whose=yours' })).toBe('my-skills');
    // A bot's page from before the You pages is the bot's own page.
    expect(canonical('/settings?page=my-secrets&bot=b-release')).toBeNull();
    expect(canonical('/settings?page=plugins&tab=browsers&pair=project-a')).toBe('/settings?page=my-browsers&pair=project-a');
    expect(canonical('/settings?page=plugins&tab=browsers&whose=team')).toBe('/settings?page=browsers');
    expect(browserPluginsUrl('project-a').search).toBe('?page=my-browsers&pair=project-a');
  });

  it('leads a project’s former Members page to its people: the team’s page, and a Member from there to their own', () => {
    const people = canonicalSettingsUrl(new URL('https://gitspace.test/settings?project=storefront&page=members'));
    expect(people?.search).toBe('?page=people&for=storefront');
    expect(people && ownPageUrl(people)?.search).toBe('?page=my-people&for=storefront');
    expect(canonical('/settings?page=people&whose=yours')).toBe('/settings?page=my-people');
  });

  it('leaves a page’s own parameters behind on another page, and keeps them on the same one', () => {
    const browsers = new URL('https://gitspace.test/settings?page=browsers&pair=project-a&whose=team&machine=machine-a');
    expect(settingsUrl('browsers', new URL(browsers)).href).toBe(browsers.href);
    expect(settingsUrl('inference', new URL(browsers)).href).toBe('https://gitspace.test/settings?page=inference&machine=machine-a');
    expect(setProductRoute(new URL(browsers), 'board').href).toBe('https://gitspace.test/board?machine=machine-a');
  });
});

describe('Back to work', () => {
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  /** A tall scrolling board column, as the work screen draws it. */
  const column = (): HTMLElement => {
    const element = document.createElement('div');
    element.setAttribute('data-return-scroll', 'board:needs-you');
    document.body.append(element);
    return element;
  };

  it('returns to the exact address Settings was opened from, across Settings pages, scrolled as it was', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    const work = `${window.location.origin}/board?project=project-a&workspace=space-a&group=phase&projects=project-a%2Cproject-b`;
    window.history.replaceState(null, '', work);
    column().scrollTop = 640;
    navigateProductUrl(settingsUrl('inference'));
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.search).toBe('?page=inference');
    // The work screen is gone while Settings shows; it draws its column again, unscrolled, on the way back.
    document.body.replaceChildren();
    navigateProductUrl(settingsUrl('github'));
    const github = new URL(window.location.href);
    github.searchParams.delete('github');
    navigateProductUrl(github, 'replace');
    leaveSettings();
    expect(window.location.href).toBe(work);
    const redrawn = column();
    await vi.waitFor(() => expect(redrawn.scrollTop).toBe(640));
  });

  it('opens the board when Settings was opened directly', () => {
    window.history.replaceState(null, '', '/settings?page=machines&machine=machine-a');
    leaveSettings();
    expect(window.location.href).toBe(`${window.location.origin}/board?machine=machine-a`);
  });
});

describe('Project settings', () => {
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('addresses a project\'s page in Settings by query, Repositories for an unknown page, and keeps that address as it is', () => {
    window.history.replaceState(null, '', '/board?project=project-a&workspace=space-a&group=phase');
    const url = projectSettingsUrl('project-a', 'contacts');
    expect(`${url.pathname}${url.search}`).toBe('/settings?project=project-a&page=contacts');
    expect(projectSettingsFromLocation(url)).toEqual({ projectId: 'project-a', page: 'contacts' });
    expect(projectSettingsFromLocation(new URL('/settings?project=project-a&page=profile', window.location.origin))).toEqual({ projectId: 'project-a', page: 'repositories' });
    expect(projectSettingsFromLocation(new URL('/settings?page=profile', window.location.origin))).toBeNull();
    expect(canonicalSettingsUrl(projectSettingsUrl('project-a', 'repositories'))).toBeNull();
    // Account Settings leaves the project behind.
    expect(settingsUrl('profile', url).searchParams.has('project')).toBe(false);
  });

  it('opens a project’s former Secrets page on Secrets & values with the project picked, a Member’s on their own', () => {
    const former = new URL('https://gitspace.test/settings?project=project-a&page=secrets');
    expect(projectSettingsFromLocation(former)).toBeNull();
    const now = canonicalSettingsUrl(former);
    expect(`${now?.pathname}${now?.search}`).toBe('/settings?page=secrets&for=project-a');
    expect(now && canonicalSettingsUrl(now)).toBeNull();
    expect(now && ownPageUrl(now)?.search).toBe('?page=my-secrets&for=project-a');
    expect(ownPageUrl(new URL('https://gitspace.test/settings?page=secrets&item=secret%3ADEPLOY_KEY'))?.search).toBe('?page=my-secrets&item=secret%3ADEPLOY_KEY');
    // A plain address of the team's page, and a page a Member has none of, say who manages it.
    expect(ownPageUrl(new URL('https://gitspace.test/settings?page=secrets'))).toBeNull();
    expect(ownPageUrl(new URL('https://gitspace.test/settings?page=audit&for=project-a'))).toBeNull();
  });

  it('returns to the project\'s exact prior address across its pages, scrolled as it was', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
    const work = `${window.location.origin}/?project=project-a&workspace=space-a`;
    window.history.replaceState(null, '', work);
    const pane = document.createElement('div');
    pane.setAttribute('data-return-scroll', 'conversation');
    document.body.append(pane);
    pane.scrollTop = 320;
    navigateProductUrl(projectSettingsUrl('project-a', 'repositories'));
    document.body.replaceChildren();
    navigateProductUrl(projectSettingsUrl('project-a', 'environment'));
    leaveProjectSettings('project-a');
    expect(window.location.href).toBe(work);
    const redrawn = document.createElement('div');
    redrawn.setAttribute('data-return-scroll', 'conversation');
    document.body.append(redrawn);
    await vi.waitFor(() => expect(redrawn.scrollTop).toBe(320));
  });

  it('opens the project the picker switched to, or the project opened directly, at its own view', () => {
    window.history.replaceState(null, '', '/?project=project-a&workspace=space-a');
    navigateProductUrl(projectSettingsUrl('project-a', 'contacts'));
    navigateProductUrl(projectSettingsUrl('project-b', 'contacts'));
    leaveProjectSettings('project-b');
    expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=project-b');
    window.history.replaceState(null, '', '/settings?project=project-c&page=secrets');
    leaveProjectSettings('project-c');
    expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=project-c');
  });
});

describe('the approval page', () => {
  it('is /approve/<scriptId>/<n> and reads back the version it shows', () => {
    const url = scriptApprovalUrl('2f1c-9a', 3, new URL('https://crumbco.gitspace.sh/board?project=crumb'));
    expect(url.href).toBe('https://crumbco.gitspace.sh/approve/2f1c-9a/3');
    expect(scriptApprovalFromPath(url.pathname)).toEqual({ scriptId: '2f1c-9a', n: 3 });
    expect(scriptApprovalFromPath('/approve/2f1c-9a/0')).toBeNull();
    expect(scriptApprovalFromPath('/approve/2f1c-9a')).toBeNull();
    expect(scriptApprovalFromPath('/confirm/abc')).toBeNull();
  });
});
