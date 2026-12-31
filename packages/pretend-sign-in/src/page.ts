// The pretend Google's page, in place of `emulate`'s own: it says at the top that it is not Google, and lists the test
// people. It has no script; each choice is a form.
import type { TestPerson } from './index.js';

const STYLE = `*{box-sizing:border-box;margin:0}body{font:14px/1.45 system-ui,sans-serif;background:#fafafa;color:#171717;min-height:100vh}
.bar{background:repeating-linear-gradient(-45deg,#fde68a 0 12px,#fef3c7 12px 24px);color:#78350f;font-size:12px;font-weight:600;text-align:center;padding:8px 16px}
main{width:360px;max-width:calc(100% - 32px);margin:32px auto;padding:24px;background:#fff;border:1px solid #e5e5e5;border-radius:16px;display:flex;flex-direction:column;gap:16px}
h1{font-size:20px;font-weight:500}.soft{color:#525252;font-size:13px}.mail{color:#737373;font-size:12px;overflow-wrap:anywhere}
.list{border:1px solid #e5e5e5;border-radius:12px;overflow:hidden}.list form+form{border-top:1px solid #e5e5e5}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}button:focus-visible,a:focus-visible{outline:2px solid #1a73e8;outline-offset:2px}
.person{display:flex;align-items:center;gap:12px;width:100%;padding:10px 12px;text-align:left}button.person:hover{background:#fafafa}.person b{font-weight:500}
.face{flex:none;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:50%;background:#525252;color:#fff;font-weight:600}
.row{display:flex;flex-wrap:wrap;gap:8px}.main,.quiet{min-height:36px;border-radius:18px;padding:0 20px;font-size:13px;font-weight:500}.main{background:#1a73e8;color:#fff}.main:hover{background:#1765cc}.quiet{color:#1a73e8}.quiet:hover{background:#f5f5f5}
a{color:#525252;font-size:12px;align-self:flex-start}`;

const escaped = (text: string) => text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
const face = ({ name, role, email }: TestPerson) => `<span class="face" aria-hidden="true">${escaped([...name][0] ?? '?')}</span><span><b>${escaped(name)}</b> <span class="soft">${escaped(role)}</span><br><span class="mail">${escaped(email)}</span></span>`;

/** `body` under the bar that says whose page it is. `workspace`: the workspace's name. */
function page(workspace: string, title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escaped(title)}</title><style>${STYLE}</style></head>
<body><p class="bar">Pretend Google, for test people of the workspace “${escaped(workspace)}”. Nothing here reaches Google.</p><main>${body}</main></body></html>`;
}

/** The page a sign-in begins on. `me`: who signs in, when that is known; null shows everybody. `action`: where a choice is
 * posted, with `fields` of the app's request. `refuse`: the app's address with a refusal. `others`: this page with `me`
 * left open. */
export function choicePage(input: { workspace: string; app: string; people: readonly TestPerson[]; me: TestPerson | null; action: string; fields: Readonly<Record<string, string>>; refuse: string; others: string }): string {
  const { workspace, app, people, me, action, fields, refuse, others } = input;
  const form = (person: TestPerson, button: string) => `<form method="post" action="${escaped(action)}">${Object.entries({ ...fields, email: person.email }).map(([name, value]) => `<input type="hidden" name="${escaped(name)}" value="${escaped(value)}">`).join('')}${button}</form>`;
  if (me !== null) return page(workspace, `Continue as ${me.name}`, `<div class="person" style="padding:0">${face(me)}</div>
<p>${escaped(app)} wants to know ${escaped(me.name)}’s name, email address and picture.</p>
<div class="row">${form(me, `<button class="main">Continue as ${escaped(me.name)}</button>`)}<a class="quiet" style="display:inline-flex;align-items:center;text-decoration:none;color:#1a73e8" href="${escaped(refuse)}">Refuse</a></div>
<a href="${escaped(others)}">Somebody else</a>`);
  if (people.length === 0) return page(workspace, 'No test people yet', '<h1>No test people yet</h1><p class="soft">A Lead adds them in the project’s settings, under Sites &amp; test people.</p>');
  return page(workspace, 'Choose a test person', `<div><h1>Choose a test person</h1><p class="soft">to continue to ${escaped(app)}</p></div>
<div class="list">${people.map((person) => form(person, `<button class="person">${face(person)}</button>`)).join('')}</div>
<a href="${escaped(refuse)}">Refuse</a>`);
}

export function problemPage(workspace: string, title: string, text: string): string {
  return page(workspace, title, `<h1>${escaped(title)}</h1><p class="soft">${escaped(text)}</p>`);
}
