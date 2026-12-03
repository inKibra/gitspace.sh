import { DEFAULT_DOMAINS, domainsFromSettings } from '@gitspace/protocol-environment/domains';
import { expect, it } from 'vitest';
import { appForLocation, type OperatorWebApp } from './app-choice.js';

const onPrem = domainsFromSettings({ ACCOUNT_DOMAIN: 'account.test', SERVICE_DOMAIN: 'relay.test' });

it.each<[string, string, OperatorWebApp]>([
  ['gitspace.sh', '/', 'marketing'],
  ['gitspace.sh', '/notes', 'marketing'],
  ['gitspace.sh', '/operators', 'marketing'],
  ['gitspace.sh', '/operator', 'operator'],
  ['platform.gitspace.sh', '/', 'platform'],
  ['platform.gitspace.sh', '/operator', 'operator'],
  ['platform.gitspace.sh', '/operator/accounts/u-1', 'operator'],
  ['api.gitspace.sh', '/', 'platform'],
  ['127.0.0.1', '/', 'platform'],
  ['brad.gitspace.sh', '/', 'platform'],
])('%s%s shows the %s app', (hostname, pathname, app) => {
  expect(appForLocation({ hostname, pathname }, DEFAULT_DOMAINS)).toBe(app);
});

it.each<[string, OperatorWebApp]>([
  ['account.test', 'marketing'],
  ['platform.account.test', 'platform'],
  ['gitspace.sh', 'platform'],
])('an install at its own domains shows %s the %s app', (hostname, app) => {
  expect(appForLocation({ hostname, pathname: '/' }, onPrem)).toBe(app);
});
