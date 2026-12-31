import { afterEach, describe, expect, it } from 'bun:test';
import { installed } from './installed.js';

const closing: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closing.splice(0)) await close(); });

const APP = 'app.example', GOOGLE = 'https://account.gitspace.test/pretend-google/workspace';
const cookie = (name: string, value: string, domain = APP, hostOnly = true) => ({ name, value, domain, hostOnly, path: '/', secure: true, httpOnly: true, sameSite: 'lax' });

/** Your Chrome with the workspace's group (Chrome group 7), whose app at app.example you are signed in to in tab 1, and a
 * project with Maya and Theo. */
async function signedIn() {
  const chrome = await installed({ live: true });
  Object.assign(chrome.groupPeople, { google: GOOGLE, hosts: [APP], people: [{ id: 'maya', name: 'Maya', role: 'Admin', email: 'order+maya@gssh.dev', unread: 0 }, { id: 'theo', name: 'Theo', role: '', email: 'order+theo@gssh.dev', unread: 2 }] });
  await chrome.relay(undefined, { addTab: true, comments: true, testPeople: true });
  chrome.cookies.push(cookie('session', 'yours'), cookie('sso', 'yours', '.example', false), cookie('__Host-gitspace-service', 'gitspace'), cookie('session', 'bank', 'bank.example'));
  const storage = (tabId = 1) => chrome.page(tabId).window.localStorage;
  storage().setItem('token', 'yours');
  const groupId = chrome.grant.body.groupId;
  return {
    chrome, storage, groupId,
    become: (who: string) => chrome.popup({ become: { groupId, who } }),
    /** The cookies as `name=value at domain`, but for those a switch leaves alone. */
    logins: () => chrome.cookies.map(({ name, value, domain }) => `${name}=${value} at ${domain}`).sort(),
  };
}
const ALONE = ['__Host-gitspace-service=gitspace at app.example', 'session=bank at bank.example'];

describe('using a workspace’s app as a test person', () => {
  it('each keeps their own login; GitSpace’s own and every other site’s stay', async () => {
    const { chrome, storage, become, logins } = await signedIn();
    expect(await become('maya')).toMatchObject({ groups: [{ as: { who: 'maya' } }] });
    // Signed out as Maya, and known to the pretend Google.
    expect(logins()).toEqual([...ALONE, 'gitspace-pretend-person=maya at account.gitspace.test'].sort());
    expect([storage().getItem('token'), chrome.reloads]).toEqual([null, [1]]);

    chrome.cookies.push(cookie('session', 'mayas'));
    storage().setItem('token', 'mayas');
    await become('theo');
    expect([logins(), storage().getItem('token')]).toEqual([[...ALONE, 'gitspace-pretend-person=theo at account.gitspace.test'].sort(), null]);

    // Kept by this Chrome, not by the worker, which stops when idle.
    await chrome.restart();
    await chrome.relay(undefined, { addTab: true, comments: true, testPeople: true });
    await become('maya');
    expect([logins().filter(login => login.includes('app.example')), storage().getItem('token')]).toEqual([['__Host-gitspace-service=gitspace at app.example', 'session=mayas at app.example'], 'mayas']);
    await become('');
    expect([logins(), storage().getItem('token')]).toEqual([[...ALONE, 'session=yours at app.example', 'sso=yours at .example'].sort(), 'yours']);
  });

  it('a page of the app opened later gets the storage of whom it is used as, once', async () => {
    const { chrome, storage, become } = await signedIn();
    await chrome.closeTab(1);
    await become('maya');
    chrome.tabs.set(4, { id: 4, groupId: 7, url: `https://${APP}/orders`, index: 4, windowId: 1 });
    storage(4).setItem('token', 'yours');
    await chrome.updateTab(4, { status: 'loading' });
    expect([storage(4).getItem('token'), chrome.reloads]).toEqual([null, [4]]);
    await chrome.updateTab(4, { status: 'loading' });
    expect(chrome.reloads).toEqual([4]);
  });

  it('closing the group makes you yourself again, and forgets the others', async () => {
    const { chrome, become, logins } = await signedIn();
    await become('maya');
    chrome.cookies.push(cookie('session', 'mayas'));
    await chrome.closeGroup(7);
    await chrome.waitFor(() => true);
    expect(logins()).toEqual([...ALONE, 'session=yours at app.example', 'sso=yours at .example'].sort());
    expect(JSON.stringify(chrome.stored.get('test-people'))).not.toContain('mayas');
  });

  it('the popup and the tab’s bar say whom you are and offer the others', async () => {
    const { chrome, groupId } = await signedIn();
    // The tab you look at has the workspace's bar, which asks the account whom you could be.
    chrome.activate(1);
    await chrome.waitFor(() => chrome.workspaceRequests.length > 0);
    const popup = await chrome.openPopup();
    closing.push(popup.close);
    const choices = () => [...popup.document.querySelectorAll('[role="radio"]')];
    expect(choices().map(node => `${node.textContent}${node.getAttribute('aria-checked') === 'true' ? ' (now)' : ''}`)).toEqual(['You (now)', 'Maya', 'Theo· 2']);
    const [, maya] = choices();
    if (!(maya instanceof popup.window.HTMLElement)) throw new Error('The popup offers no Maya');
    maya.click();
    await chrome.waitFor(() => chrome.cookies.some(({ value }) => value === 'maya'));
    await popup.rendered();
    expect(popup.document.body.textContent).toContain('Maya, Admin · order+maya@gssh.dev');
    expect(popup.document.body.textContent).toContain('New mail for Theo');
    expect(chrome.overlays('target-1').at(-1)).toMatchObject({ show: { mode: 'idle', as: { who: 'maya' } } });
    const bar = chrome.page(1).roots.map(root => root.textContent).join(' ');
    expect(bar).toContain('Maya · test person · Admin');
    // Back to you, from the bar.
    await (await chrome.fromPage(1, 'become ')).reply;
    expect(await chrome.popup({ popupState: true })).toMatchObject({ groups: [{ groupId, as: { who: '' } }] });
  });
});
