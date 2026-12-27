// End-to-end check of a sign-in's way back (`src/sign-in.ts`) in a real Chrome, with the extension built from this
// checkout, an empty profile, and an account page, a provider and a listener of its own, all on this computer. It checks
// what only Chrome can show: that the address is stopped with no connection to the listener, whichever way a provider
// goes there, that the account's page alone gets it, that everything else on that port still loads, and that Chrome's
// history doesn't hold it.
//
//   bun scripts/e2e-sign-in.ts --chrome <chrome binary>
//
// Needs `openssl` for the provider's certificate. Exits 0 when every check passes.
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import puppeteer, { type Page } from 'puppeteer-core';
import { extensionFiles } from '../src/index.js';

/** Chrome's own API, in the functions that run in the extension's popup page. */
declare const chrome: { runtime: { reload(): void } };

const { values } = parseArgs({ options: { chrome: { type: 'string' } } });
if (!values.chrome) throw new Error('Pass --chrome');
const root = await mkdtemp(join(tmpdir(), 'gitspace-sign-in-chrome-'));
const certificate = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost']);
if (!certificate.success) throw new Error(`openssl: ${certificate.stderr.toString()}`);

const html = (body: string) => new Response(`<!doctype html><title>Page</title>${body}`, { headers: { 'content-type': 'text/html' } });
/** What the tool's port was asked, but for icons: a sign-in's address must never be here. */
const reached: string[] = [];
const tool = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) { const { pathname, search } = new URL(request.url); if (pathname !== '/favicon.ico') reached.push(pathname + search); return html('The tool'); } });
const back = `http://127.0.0.1:${tool.port}/oauth/callback`;
/** The provider: it goes back by a redirect, by a script, from a page it opened in a new tab, or with a form. */
const provider = Bun.serve({
  hostname: '127.0.0.1', port: 0, tls: { key: Bun.file(join(root, 'key.pem')), cert: Bun.file(join(root, 'cert.pem')) },
  fetch(request) {
    const url = new URL(request.url), address = `${back}?code=code-${url.pathname.slice(1)}&state=${url.searchParams.get('state')}`;
    if (url.pathname === '/redirect') return Response.redirect(address, 302);
    if (url.pathname === '/script') return html(`<script>location.href = ${JSON.stringify(address)}</script>`);
    if (url.pathname === '/child') return html(`<a id="next" target="_blank" rel="opener" href="/redirect?state=${url.searchParams.get('state')}">Continue</a>`);
    if (url.pathname === '/form') return html(`<form method="post" action="${back}"><input name="code" value="code-form"><input name="state" value="${url.searchParams.get('state')}"></form><script>document.forms[0].submit()</script>`);
    return html('Provider');
  },
});
/** The account's page, with a card's part of the talk (`sign-in-extension.ts` in account-web). */
const account = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => html(`<script>
  const { port1, port2 } = new MessageChannel(), waiting = new Map(); let n = 0;
  window.answers = [];
  window.ask = message => { const { promise, resolve } = Promise.withResolvers(); waiting.set(++n, resolve); port1.postMessage({ n, message }); return promise; };
  port1.onmessage = ({ data }) => { if (data.answer) answers.push(data.answer); else waiting.get(data.n)?.(data.reply); };
  window.postMessage({ gitspaceSignIn: 'connect' }, location.origin, [port2]);
</script>`) });
const accountUrl = `http://localhost:${account.port}`;

let failed = false;
function check(what: string, got: unknown, wanted: unknown) {
  const ok = Bun.deepEquals(got, wanted);
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`}`);
}

const folder = join(root, 'extension'), profile = join(root, 'profile');
await mkdir(folder); await mkdir(join(profile, 'Default'), { recursive: true });
for (const [name, content] of Object.entries(extensionFiles(accountUrl))) await writeFile(join(folder, name), content);
// Chrome runs an unpacked extension only with this on.
await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
const browser = await puppeteer.launch({ executablePath: values.chrome, userDataDir: profile, headless: true, enableExtensions: true, pipe: true, args: ['--no-first-run', '--no-sandbox', '--ignore-certificate-errors'] });
try {
  const extension = await browser.installExtension(folder);
  await browser.waitForTarget(target => target.type() === 'service_worker' && target.url().startsWith(`chrome-extension://${extension}/`));
  const card = await browser.newPage();
  await card.goto(accountUrl);
  const ask = (message: object): Promise<unknown> => card.evaluate(`window.ask(${JSON.stringify(message)})`);
  const answers = (): Promise<unknown> => card.evaluate('window.answers.splice(0)');
  // The card's tab is behind the provider's, where Chrome draws no frames to wait by.
  const answered = async () => { await card.waitForFunction('window.answers.length > 0', { polling: 100, timeout: 10_000 }); return answers(); };
  const open = async (id: string, path: string, form = false): Promise<Page> => {
    const opening = browser.waitForTarget(target => target.url().startsWith(provider.url.origin) && target.url().endsWith(`?state=${id}`) || target.url().startsWith('chrome-extension://') && target.url().includes(`signed-in.html?said=Handing+the+answer+to+${id}+`));
    check(`${id}: opens`, await ask({ op: 'open', id, form, url: `${provider.url.origin}/${path}?state=${id}`, address: { host: '127.0.0.1', port: tool.port, path: '/oauth/callback' }, state: id, program: id, workspace: 'Menu' }), { opened: true });
    const page = await (await opening).page();
    if (!page) throw new Error('The provider’s tab has no page');
    return page;
  };

  const elsewhere = await browser.newPage();
  check('the extension is there for the account’s page', await ask({ op: 'ready' }), { ready: true, watching: [] });
  for (const id of ['redirect', 'script']) {
    const page = await open(id, id);
    check(`${id}: the card gets the address`, await answered(), [{ id, address: `${back}?code=code-${id}&state=${id}` }]);
    await ask({ op: 'result', id, said: `${id} has the answer.` });
    await page.waitForFunction(`document.getElementById("said")?.textContent === ${JSON.stringify(`${id} has the answer.`)}`, { polling: 100, timeout: 10_000 });
    check(`${id}: the tab says so`, new URL(page.url()).pathname, '/signed-in.html');
  }
  const first = await open('child', 'child');
  await first.click('#next');
  check('a tab the provider opened: the card gets the address', await answered(), [{ id: 'child', address: `${back}?code=code-redirect&state=child` }]);
  const posted = await open('form', 'form', true);
  await posted.waitForFunction(`location.pathname === '/signed-in.html'`, { polling: 100, timeout: 10_000 });
  check('a form: the card gets it', await answered(), [{ id: 'form', address: back, form: 'code=code-form&state=form' }]);

  // Another sign-in's address is stopped in the watched tab and goes nowhere; the rest of the port loads.
  const watched = await open('other', 'page');
  await watched.goto(`${back}?code=code-foreign&state=foreign`).catch(() => undefined);
  await watched.goto(`http://127.0.0.1:${tool.port}/health`);
  await elsewhere.goto(`${back}?own=1`);
  check('another state goes to nobody', await answers(), []);
  check('the tool’s port saw only what isn’t a sign-in’s', reached, ['/health', '/oauth/callback?own=1']);
  await ask({ op: 'stop', id: 'other' });
  await watched.goto(`${back}?code=after&state=other`);
  check('a sign-in that is over stops nothing', reached.at(-1), '/oauth/callback?code=after&state=other');

  // Another site gets no answer from the extension.
  await elsewhere.goto(`http://127.0.0.1:${account.port}/`);
  check('another site is not answered', await elsewhere.evaluate(`(() => { const { promise, resolve } = Promise.withResolvers(); setTimeout(resolve, 1000, 'nothing'); return Promise.race([window.ask({ op: 'ready' }), promise]); })()`), 'nothing');

  // Chrome may stop the worker while somebody signs in.
  const later = await open('later', 'page');
  const worker = browser.targets().find(target => target.type() === 'service_worker');
  await (await worker?.worker())?.close();
  await later.goto(`${provider.url.origin}/redirect?state=later`).catch(() => undefined);
  check('after the worker stopped: the card gets the address', await answered(), [{ id: 'later', address: `${back}?code=code-redirect&state=later` }]);

  await browser.close();
  const history = new Database(join(profile, 'Default', 'History'), { readonly: true });
  check('Chrome’s history holds the visit of its own and no sign-in’s', [history.query('SELECT count(*) AS n FROM urls WHERE url LIKE ?').get('%own=1'), history.query('SELECT count(*) AS n FROM urls WHERE url LIKE ?').get('%code=code-%')], [{ n: 1 }, { n: 0 }]);
  history.close();
} finally {
  await browser.close();
  for (const server of [tool, provider, account]) await server.stop(true);
  await rm(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
