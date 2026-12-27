// A person's square (`settings.square`): the steps there are for them, each read from what it is about whenever it is
// asked, with what is connected by name. What they closed and which news they saw is stored with their settings.
import { getSquareContract, setSquareContract } from '@gitspace/protocol/rpc-contract';
import { isPlanFor } from '@gitspace/protocol/onboarding';
import type { SquareStep, SquareStepView, SquareView } from '@gitspace/protocol/square';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { MODEL_PROVIDER_NAMES } from '@gitspace/protocol-runtime/model-providers';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject, principalObject } from './account-objects.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { fact, stepFacts } from './step-facts.js';

/** What in the audit log says that somebody took one of the two first steps. */
type FirstId = Extract<SquareStep, 'answer' | 'start'>;
const FIRST: Readonly<Record<FirstId, string>> = { answer: 'prompt.answer', start: 'workspace.create' };
const FIRST_IDS: readonly FirstId[] = ['answer', 'start'];

export async function squareOf(env: Env, userId: string, viewer: ProjectViewer): Promise<SquareView> {
  const { principalId } = viewer, staff = viewer.accountRole !== 'member';
  const own = principalObject(env.USER_SETTINGS, principalId), vault = accountObject(env.CREDENTIALS, userId);
  const [state, joining, plan, facts, person, clients, slack, linked] = await Promise.all([
    own.square(), own.joining(), accountObject(env.USER_SETTINGS, userId).onboardingPlan(), stepFacts(env, userId, viewer), fact('person', accountObject(env.GITHUB_APP, userId).person(principalId)), fact('mcp', vault.mcpClientNames(principalId)),
    fact('slack', acrossRelease(() => vault.slackState())), fact('slack-links', acrossRelease(() => vault.slackLinks(principalId))),
  ]);
  const { projects, machines, people, asked, skills, plugins, browsers, installed, accounts, invites, stands, code } = facts;
  const may = (action: 'workspace.claim' | 'workspace.create'): boolean => (projects ?? []).some(({ allowed }) => allowed.includes(action));
  const works = may('workspace.claim');
  // Only somebody new is asked for the two, and only until each is seen done once.
  const open = !state.begun ? [] : FIRST_IDS.filter((id) => !state.done.includes(id));
  const acted: readonly string[] | null = open.length ? await fact('audit', accountObject(env.AUDIT_LOG, userId).acted(principalId, open.map((id) => FIRST[id]))) : [];
  const now = open.filter((id) => acted?.includes(FIRST[id]));
  if (now.length) await own.squareDone(now);
  const first = (id: FirstId): boolean => state.done.includes(id) || now.includes(id);

  const steps: SquareStepView[] = [];
  const add = (when: boolean, id: SquareStep, done: boolean, about: readonly string[] = []): void => { if (when) steps.push({ id, done, about: [...new Set(about)] }); };
  add(state.begun && works, 'answer', first('answer'));
  add(state.begun && may('workspace.create'), 'start', first('start'));
  const connected = [...accounts?.own ?? [], ...(staff ? Object.values(accounts?.accounts ?? {}).flat() : [])].filter(({ disabled }) => !disabled);
  // Nobody whose work the team's login runs is asked for one of their own.
  add(accounts !== null && (staff || works && (stands.length > 0 || connected.length > 0)), 'inference', stands.length === 0 && (connected.length > 0 || facts.runs), connected.map(({ provider }) => MODEL_PROVIDER_NAMES[provider] ?? provider));
  add(staff, 'team-github', installed === true);
  add(installed === true && code, 'github', (person?.tokens.length ?? 0) > 0, person?.tokens.map(({ login }) => login));
  add(staff, 'machine', (machines?.length ?? 0) > 0, machines?.map(({ label }) => label));
  add(true, 'mcp', (clients?.length ?? 0) > 0, clients ?? []);
  add(works, 'plugin', (plugins?.length ?? 0) > 0, plugins?.map(({ label }) => label));
  const missing = asked.filter(({ done }) => !done);
  add(asked.length > 0, 'secrets', missing.length === 0, (missing.length ? missing : asked).map(({ name }) => name));
  add(code, 'chrome', browsers?.pairings.some(({ owner }) => owner?.principalId === principalId) === true);
  add(works, 'skill', skills?.some(({ source }) => source === 'user') === true);
  const slackOn = slack?.app?.installation != null;
  add(slackOn, 'slack', (linked?.links.length ?? 0) > 0);
  add(staff && !slackOn, 'team-slack', false);
  add(staff, 'invite', (invites?.length ?? 0) > 0 || (people?.filter(({ kind, status }) => kind === 'person' && status === 'active').length ?? 0) > 1);
  const rest = { newsSince: state.newsSince, hidden: state.hidden };
  // What the team set for somebody new is theirs only.
  if (joining === null) return { steps, own: [], tips: [], tipsOff: [], ...rest };
  const order = [...plan.join, ...plan.later], level = (id: string) => order.find((step) => step.id === id)?.level, at = (id: string) => order.findIndex((step) => step.id === id);
  const theirs = plan.own.filter((entry) => isPlanFor(entry.for, projects ?? []));
  return {
    steps: steps.filter(({ id }) => level(id) !== 'off').sort((left, right) => at(left.id) - at(right.id)),
    own: theirs.filter(({ id, kind }) => kind === 'step' && level(id) !== 'off').sort((left, right) => at(left.id) - at(right.id)).map((entry) => ({ entry, done: joining.ticked.includes(entry.id) })),
    tips: theirs.filter(({ kind }) => kind === 'tip'), tipsOff: plan.tipsOff, ...rest,
  };
}

/** `bot`: the caller is a bot, which has no square. */
export function squareProcedures(env: Env, userId: string, viewer: ProjectViewer, bot: boolean) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const get = server.implement(getSquareContract).handler(async ({ errors }) => {
    try { return ok(bot ? null : await squareOf(env, userId, viewer)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read what you can set up', message: error instanceof Error ? error.message : String(error) })); }
  });
  const set = server.implement(setSquareContract).handler(async ({ input, errors }) => {
    try {
      if (bot) throw new Error('A bot has no square');
      await principalObject(env.USER_SETTINGS, viewer.principalId).changeSquare(input);
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'change the square', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { get, set };
}
