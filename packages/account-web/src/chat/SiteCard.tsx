import { askAnswererName } from '@gitspace/blocks';
import type { OwnSites, ProjectSites, SiteAnswer } from '@gitspace/protocol/browser-sites';
import { BROWSER_SITE_LEVELS, browserOriginCovers, type BrowserSiteLevel } from '@gitspace/protocol-environment';
import { askAnswerParts, questionClosedAs, questionState, SITE_CHOICES, SITE_OPENED, type RuntimeQuestion, type RuntimeSiteQuestion } from '@gitspace/protocol-runtime';
import { answerShown } from '@gitspace/protocol-runtime/comments';
import { Button } from '@gitspace/ui';
import { useState, type ReactNode } from 'react';
import { leadsAsked, SITE_LEVEL_LABEL, SiteLevelSelect, useOwnSites, useProjectSites } from '../browser-sites.js';
import { useHandle } from '../handle.js';
import { CLOSED_REASON, type SiteAnswers } from '../QuestionCards.js';
import { Callout, FlowError, FlowSuccess, Hint, refusalOf } from '../settings/team-kit.js';

/** What the person can do: `open` a site that is allowed, `add` it to their own list, `allow` it in the project, `ask` a
 * Lead to, or wait for the one they `asked`. */
type Form = 'open' | 'add' | 'allow' | 'ask' | 'asked';

/** `own`: null for a team Chrome, which goes by the project's list alone. `allowed`: the level the project allows the site
 * at, the most restrictive where several of its sites cover it. */
function standing(site: RuntimeSiteQuestion, project: ProjectSites, own: OwnSites | null): { form: Form; allowed: BrowserSiteLevel | null } {
  const covering = project.sites.filter(({ pattern }) => browserOriginCovers(pattern, site.host));
  const allowed = BROWSER_SITE_LEVELS.find((level) => covering.some((entry) => !entry.proposed && entry.level === level)) ?? null;
  const mine = own === null || own.sites.some(({ pattern }) => browserOriginCovers(pattern, site.host));
  const enough = allowed !== null && BROWSER_SITE_LEVELS.indexOf(allowed) >= BROWSER_SITE_LEVELS.indexOf(site.level);
  if (project.mayAllow && !enough) return { form: 'allow', allowed };
  if (allowed !== null) return { form: mine ? 'open' : 'add', allowed };
  return { form: mine && covering.length > 0 ? 'asked' : 'ask', allowed };
}

interface Outcome { title: string; text: string }
const CLOUD: Outcome = { title: 'The agent uses the cloud browser.', text: 'It sees only what anybody sees without signing in.' };
const WITHOUT: Outcome = { title: 'The agent goes on without it.', text: 'It says in its answer what it couldn’t check.' };
const ON_YOUR_LIST = 'It stays on your list. You take it off in your settings.';
const ALLOWED_TEXT: Readonly<Record<BrowserSiteLevel, string>> = { read: 'Agents may only look there.', interact: 'Agents may click and type there.', full: 'Agents may also run scripts there.' };

/** What was decided, as the question keeps it; an answer in other words shows as it is. `viewer`: who looks. */
function decided(question: RuntimeQuestion, { host, browser, owner }: RuntimeSiteQuestion, viewer: string | null): Outcome {
  const chosen = askAnswerParts(question.answer).flatMap(({ selectedOptions }) => selectedOptions);
  if (chosen.includes(SITE_OPENED)) return owner !== null && owner.principalId === viewer ? { title: `${host} is open in your Chrome.`, text: ON_YOUR_LIST } : { title: `${host} is open in ${owner === null ? browser : `${owner.name}’s Chrome`}.`, text: '' };
  return chosen.includes(SITE_CHOICES.cloud) ? CLOUD : chosen.includes(SITE_CHOICES.no) ? WITHOUT : { title: answerShown(question.answer) || 'Answered.', text: '' };
}

function Card({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return <section aria-label={title} className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
    <div className="flex flex-col gap-1"><h2 className="text-subtitle font-semibold [overflow-wrap:anywhere]">{title}</h2>{children}</div>
    <div className="flex flex-wrap gap-2">{actions}</div>
  </section>;
}

function OpenSite({ question, site, sites, viewer, onDecided }: { question: RuntimeQuestion; site: RuntimeSiteQuestion; sites: SiteAnswers; viewer: string | null; onDecided(outcome: Outcome): void }) {
  const { host, owner } = site, name = sites.projectName, team = owner === null;
  // Only its owner lets agents open a site in a person's own Chrome.
  const others = owner !== null && viewer !== null && owner.principalId !== viewer;
  const project = useProjectSites(others ? null : sites.projectId), own = useOwnSites(!team && !others);
  const [level, setLevel] = useState(site.level);
  const [busy, setBusy] = useState<SiteAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const where = team ? site.browser : 'your Chrome';
  const answer = async (reply: SiteAnswer, at: BrowserSiteLevel, outcome: Outcome | null) => {
    setBusy(reply);
    setError(null);
    try {
      await sites.answer(question.id, reply, at);
      // The question stays open while a Lead is asked, and the lists say that one is.
      if (outcome) onDecided(outcome);
      else await Promise.all([project.refresh(), own.refresh()]);
    } catch (cause) { setError(refusalOf(cause, 'Answer the agent')); }
    finally { setBusy(null); }
  };
  const instead = <>
    <Button variant="tertiary" loading={busy === 'cloud'} disabled={busy !== null} onClick={() => void answer('cloud', site.level, CLOUD)}>{SITE_CHOICES.cloud}</Button>
    <Button variant="ghost" loading={busy === 'no'} disabled={busy !== null} onClick={() => void answer('no', site.level, WITHOUT)}>{SITE_CHOICES.no}</Button>
  </>;
  const said = (text: string) => <p className="text-body text-muted-foreground">{text}</p>;
  const refused = error ? <FlowError>{error}</FlowError> : null;
  if (others) return <Card title={`This is about ${owner.name}’s Chrome.`} actions={instead}>{said('Only they can open it there.')}{refused}</Card>;
  if (viewer === null || project.value === null || (!team && own.value === null)) {
    const unread = project.error ?? own.error;
    return <Card title={`Open ${host} in ${where}?`} actions={<>{unread ? <Button variant="secondary" onClick={() => { void project.refresh(); void own.refresh(); }}>Try again</Button> : null}{instead}</>}>
      {unread ? <FlowError>{unread}</FlowError> : <Hint>Reading who allows it…</Hint>}{refused}
    </Card>;
  }
  const { form, allowed } = standing(site, project.value, own.value), { leads } = project.value;
  const primary = (label: string, reply: SiteAnswer, at: BrowserSiteLevel, outcome: Outcome | null) => <Button variant="primary" loading={busy === reply} disabled={busy !== null} onClick={() => void answer(reply, at, outcome)}>{label}</Button>;
  switch (form) {
    case 'open': case 'add': {
      const at = allowed ?? site.level;
      const less = BROWSER_SITE_LEVELS.indexOf(at) < BROWSER_SITE_LEVELS.indexOf(site.level) ? ` ${ALLOWED_TEXT[at]}` : '';
      return <Card title={`Open ${host} in ${where}?`} actions={<>{primary(form === 'open' ? 'Open' : 'Add to my sites and open', 'open', at, { title: `${host} is open in ${where}.`, text: team ? '' : ON_YOUR_LIST })}{instead}</>}>
        {said(`${team ? `${name} allows it.` : form === 'open' ? `${name} and your own list allow it.` : `${name} allows it. It isn’t on your own list yet.`}${less}`)}{refused}
      </Card>;
    }
    case 'allow': return <Card title={`Allow ${host} in ${name}?`} actions={<>{primary('Allow and open', 'open', level, { title: `${host} is allowed in ${name}, and open in ${where}.`, text: `${ALLOWED_TEXT[level]} You change that in the project’s settings.` })}{instead}</>}>
      {said(`${allowed === null ? 'Nobody has allowed it yet.' : `The project allows it only as “${SITE_LEVEL_LABEL[allowed]}”.`} You may allow sites here, so your yes counts for everyone in the project.${team ? '' : ' It goes on your own list too.'}`)}
      <div className="pt-1"><SiteLevelSelect host={host} value={level} disabled={busy !== null} onPick={setLevel} /></div>{refused}
    </Card>;
    case 'ask': return <Card title={`Ask to allow ${host}?`} actions={<>{primary(leads.length > 1 ? 'Ask the Leads' : `Ask ${leads[0] ?? 'a Lead'}`, 'ask', site.level, null)}{instead}</>}>
      {said(`${name} doesn’t allow it. A Lead has to.`)}{refused}
    </Card>;
    case 'asked': return <Card title={`${leadsAsked(leads)}.`} actions={instead}>
      {said(`The agent goes on with other work, and opens ${host} once it is allowed.`)}{refused}
    </Card>;
  }
}

/**
 * An `ask_site` card: an agent needs a site in a Chrome that the project's list or its owner's own lacks. Above it stands
 * why. What it offers follows from whose Chrome it is, from both lists and from whether the person allows sites; it
 * answers through `projects.sites.answer`, which changes the lists as them first. A settled question says what was decided.
 */
export function SiteCard({ question, site, sites }: { question: RuntimeQuestion; site: RuntimeSiteQuestion; sites: SiteAnswers }) {
  const viewer = useHandle()?.principalId ?? null;
  const [told, setTold] = useState<Outcome | null>(null);
  const state = questionState(question);
  const outcome = told ?? (state === 'answered' ? decided(question, site, viewer) : null);
  return <div data-site-question={state} className="flex w-full min-w-0 max-w-2xl flex-col gap-3">
    <p className="text-body text-foreground [overflow-wrap:anywhere]">{site.reason}</p>
    {state === 'closed' && question.closed ? <Callout title={`${site.host} wasn’t decided.`}><span>{CLOSED_REASON[questionClosedAs(question.closed)]}</span></Callout>
      : outcome ? <FlowSuccess title={outcome.title}>{outcome.text}</FlowSuccess>
        : <OpenSite question={question} site={site} sites={sites} viewer={viewer} onDecided={setTold} />}
    {state === 'answered' && question.answeredBy ? <Hint>Answered by {askAnswererName(question.answeredBy)}{question.answeredBy.for ? ` for ${question.answeredBy.for}` : ''}</Hint> : null}
  </div>;
}
