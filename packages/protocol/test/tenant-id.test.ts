import { describe, expect, test } from 'bun:test';
import { RESERVED_ACCOUNT_LABELS } from '@gitspace/protocol-environment/domains';
import { tenantIdSchema } from '../src/deployment.js';

describe('tenant names', () => {
  test.each(RESERVED_ACCOUNT_LABELS.map((label) => [label]))('%s is reserved for GitSpace', (label) => {
    expect(tenantIdSchema.safeParse(label).success).toBe(false);
  });

  test.each([['brad'], ['docs-team'], ['my-api'], ['a'], ['u-1']])('%s is a tenant name', (name) => {
    expect(tenantIdSchema.safeParse(name).success).toBe(true);
  });

  test.each([['Brad'], ['-brad'], ['brad-'], ['br_ad'], ['']])('%s is not a DNS label', (name) => {
    expect(tenantIdSchema.safeParse(name).success).toBe(false);
  });
});
