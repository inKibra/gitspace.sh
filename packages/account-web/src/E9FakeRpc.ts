const ok = <T,>(value: T) => Promise.resolve({ status: 'ok' as const, value });
const snapshot = {
  instructions: '# How to work on Crumb\n\n- Run `bun test`\n- Fixtures live in fixtures/',
  profiles: [], browser: { origins: ['app.crumb.test'] },
  signedCallers: [
    { service: 'api', port: 'http', routes: [{ method: 'POST', path: '/hooks/*', tokens: true }, { method: 'POST', path: '/events' }] },
    { service: 'api', port: 'admin', routes: [{ method: 'GET', path: '/status' }] },
  ],
};
const revision = { n: 2, state: 'saved', baseN: null, snapshot, summary: 'Signed callers for the payment webhook', by: 'maya', via: null, at: Date.UTC(2026, 11, 1), source: 'lead', decidedBy: null, decidedAt: null, declineReason: null, imported: null };
const view = { current: revision, revisions: [revision], importState: 'done', lifecycleRetiredAt: 1 };
const any = (): Promise<unknown> => ok([]);
export const rpcClient = {
  environment: { revisions: { list: () => ok(view), save: () => ok(view), propose: () => ok(view), rollBack: () => ok(view), approve: () => ok(view), decline: () => ok(view), import: () => ok(view), reimport: () => ok(view) }, runPhase: any, runChecks: any },
  projects: { members: { list: () => ok([{ principalId: 'maya', displayName: 'Maya Chen' }]) } },
  machine: { profiles: { list: () => ok({ profiles: [], readiness: [] }) } },
  machines: any,
};
export const homeRpcUrl = '/rpc';
export const appUpdate = { available: false };
export function stepUpRpcClient() { return rpcClient; }
export function botRpcClient() { return rpcClient; }
