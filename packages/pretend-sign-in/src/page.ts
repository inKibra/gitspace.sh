// The pretend sign-in's page, in place of `emulate`'s own and the same for every provider: it says at the top whose it is
// not, and lists the test people. Each choice is a form; only the page that posts the answer has a script.
import { createHash } from 'node:crypto';
import type { TestPerson } from './index.js';

const STYLE = `*{box-sizing:border-box;margin:0}body{font:14px/1.45 system-ui,sans-serif;background:#fafafa;color:#171717;min-height:100vh}
.bar{background:repeating-linear-gradient(-45deg,#fde68a 0 12px,#fef3c7 12px 24px);color:#78350f;font-size:12px;font-weight:600;text-align:center;padding:8px 16px}
main{width:360px;max-width:calc(100% - 32px);margin:32px auto;padding:24px;background:#fff;border:1px solid #e5e5e5;border-radius:16px;display:flex;flex-direction:column;gap:16px}
h1{font-size:20px;font-weight:500}.soft{color:#525252;font-size:13px}.mail{color:#737373;font-size:12px;overflow-wrap:anywhere}
.list{border:1px solid #e5e5e5;border-radius:12px;overflow:hidden}.list form+form{border-top:1px solid #e5e5e5}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}button:focus-visible,a:focus-visible{outline:2px solid #1a73e8;outline-offset:2px}
.person{display:flex;align-items:center;gap:12px;width:100%;padding:10px 12px;text-align:left}button.person:hover{background:#fafafa}.person b{font-weight:500}
.face{flex:none;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:50%;background:#525252;color:#fff;font-weight:600}
.row{display:flex;flex-wrap:wrap;gap:8px}.main,.quiet{display:inline-flex;align-items:center;min-height:36px;border-radius:18px;padding:0 20px;font-size:13px;font-weight:500;text-decoration:none}.main{background:#1a73e8;color:#fff}.main:hover{background:#1765cc}.quiet{color:#1a73e8}.quiet:hover{background:#f5f5f5}
.link{color:#525252;font-size:12px;align-self:flex-start;text-decoration:underline;padding:0}`;
const POST = 'document.forms[0].submit()';

const HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
export const PAGE_HEADERS = { ...HEADERS, 'referrer-policy': 'no-referrer', 'content-security-policy': POLICY };
/** For `postingPage`: its one script runs, and the app sees which site posts to it. */
export const POSTING_HEADERS = { ...HEADERS, 'referrer-policy': 'strict-origin', 'content-security-policy': `${POLICY}; script-src 'sha256-${createHash('sha256').update(POST).digest('base64')}'` };

/** Whose page it is: the workspace's name, and the provider it stands in for. */
export interface Whose { workspace: string; provider: { name: string } }
type Fields = Readonly<Record<string, string>>;

const escaped = (text: string) => text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
const face = ({ name, role, email }: TestPerson) => `<span class="face" aria-hidden="true">${escaped([...name][0] ?? '?')}</span><span><b>${escaped(name)}</b> <span class="soft">${escaped(role)}</span><br><span class="mail">${escaped(email)}</span></span>`;
const form = (action: string, fields: Fields, button: string) => `<form method="post" action="${escaped(action)}">${Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${escaped(name)}" value="${escaped(value)}">`).join('')}${button}</form>`;

/** `body` under the bar that says whose page it is. */
function page({ workspace, provider: { name } }: Whose, title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escaped(title)}</title><style>${STYLE}</style></head>
<body><p class="bar">Pretend ${escaped(name)}, for test people of the workspace “${escaped(workspace)}”. Nothing here reaches ${escaped(name)}.</p><main>${body}</main></body></html>`;
}

/** The page a sign-in begins on. `me`: who signs in, when that is known; null shows everybody. `action`: where a choice is
 * posted, with `fields` of the app's request. `refuse`: the app's address with a refusal, or what is posted to `action`
 * for an app that wants its answer as a form. `others`: this page with `me` left open. */
export function choicePage(whose: Whose, input: { app: string; people: readonly TestPerson[]; me: TestPerson | null; action: string; fields: Fields; refuse: string | Fields; others: string }): string {
  const { app, people, me, action, fields, refuse, others } = input;
  const choice = (person: TestPerson, button: string) => form(action, { ...fields, email: person.email }, button);
  const refusal = (look: string) => typeof refuse === 'string' ? `<a class="${look}" href="${escaped(refuse)}">Refuse</a>` : form(action, refuse, `<button class="${look}">Refuse</button>`);
  if (me !== null) return page(whose, `Continue as ${me.name}`, `<div class="person" style="padding:0">${face(me)}</div>
<p>${escaped(app)} wants to know ${escaped(me.name)}’s name and email address.</p>
<div class="row">${choice(me, `<button class="main">Continue as ${escaped(me.name)}</button>`)}${refusal('quiet')}</div>
<a class="link" href="${escaped(others)}">Somebody else</a>`);
  if (people.length === 0) return page(whose, 'No test people yet', '<h1>No test people yet</h1><p class="soft">A Lead adds them in the project’s settings, under Sites &amp; test people.</p>');
  return page(whose, 'Choose a test person', `<div><h1>Choose a test person</h1><p class="soft">to continue to ${escaped(app)}</p></div>
<div class="list">${people.map((person) => choice(person, `<button class="person">${face(person)}</button>`)).join('')}</div>
${refusal('link')}`);
}

/** The answer to an app that wants it as a form (`response_mode=form_post`): posts `fields` to `action` by itself. */
export function postingPage(whose: Whose, app: string, action: string, fields: Fields): string {
  return page(whose, `Back to ${app}`, `<p>Back to ${escaped(app)}…</p>${form(action, fields, '<noscript><button class="main">Continue</button></noscript>')}<script>${POST}</script>`);
}

export function problemPage(whose: Whose, title: string, text: string): string {
  return page(whose, title, `<h1>${escaped(title)}</h1><p class="soft">${escaped(text)}</p>`);
}
