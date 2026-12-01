import { env, runInDurableObject } from 'cloudflare:test';
import type { AccountRole } from '@gitspace/protocol/teams';
import { invalidateDeviceAuthority } from '../src/device-authority.js';

/** Makes an enrolled device act as a person of the account with `accountRole`, as an accepted invite will: the
 * principal's row and the device's mapping, written straight into the vault. */
export async function actAs(deviceId: string, principalId: string, accountRole: Exclude<AccountRole, 'owner'>): Promise<void> {
  await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
    state.storage.sql.exec("INSERT OR IGNORE INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', ?, ?, ?, 'active')", principalId, principalId, Date.now(), accountRole);
    state.storage.sql.exec('INSERT INTO device_principal(device_id, principal_id) VALUES (?, ?)', deviceId, principalId);
  });
  invalidateDeviceAuthority();
}
