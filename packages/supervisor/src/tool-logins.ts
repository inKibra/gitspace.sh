// The logins of the computer's user that a workspace's commands may be let use (`machine-logins.ts` in `protocol`). Only
// the files a tool keeps its login in, and never one that names a command its owner's own tool runs outside: such a file
// is read, not written.
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** Where a tool keeps its login. `places`: its folder in the user's home, the first being where the tool looks in a
 * workspace's. `read`: files it only reads. `renew`: folders it writes a renewed login in. `signs`: what shows that there
 * is one. */
const TOOL_LOGINS = {
  // `config` and `credentials` can name a command (`credential_process`).
  aws: { places: ['.aws'], read: ['config', 'credentials'], renew: ['sso/cache', 'cli/cache', 'login/cache'], signs: ['credentials', 'sso/cache', 'login/cache'] },
  wrangler: { places: ['.config/.wrangler', 'Library/Preferences/.wrangler', '.wrangler'], read: [], renew: ['config'], signs: ['config/default.toml'] },
  pscale: { places: ['.config/planetscale'], read: ['access-token', 'pscale.yml'], renew: [], signs: ['access-token'] },
  pulumi: { places: ['.pulumi'], read: ['credentials.json'], renew: [], signs: ['credentials.json'] },
} as const satisfies Record<string, { places: readonly [string, ...string[]]; read: readonly string[]; renew: readonly string[]; signs: readonly string[] }>;
export type ToolLogin = keyof typeof TOOL_LOGINS;
const TOOLS: readonly ToolLogin[] = ['aws', 'wrangler', 'pscale', 'pulumi'];

/** One file or folder of a login: `place` in a workspace's home leads to `source`. */
export interface LoginPart { readonly place: string; readonly source: string; readonly renews: boolean }

/** The tool's folder in `home`, null where it holds no login. The folder itself may be a link, as WSL's to Windows, but
 * only to one of its own name. */
async function loginFolder(login: ToolLogin, home: string): Promise<string | null> {
  const { places, signs } = TOOL_LOGINS[login];
  for (const place of places) {
    const folder = await realpath(join(home, place)).catch(() => null);
    if (folder === null || basename(folder) !== basename(place)) continue;
    for (const sign of signs) {
      const found = await lstat(join(folder, sign)).catch(() => null);
      if (found?.isFile() || found?.isDirectory() && (await readdir(join(folder, sign)).catch(() => [])).length > 0) return folder;
    }
  }
  return null;
}

/** The tools whose login the user has, whose home is `home`. */
export async function foundLogins(home: string): Promise<ToolLogin[]> {
  const folders = await Promise.all(TOOLS.map(login => loginFolder(login, home)));
  return TOOLS.filter((_, index) => folders[index] !== null);
}

/** What of `login` a workspace gets. A link inside the tool's folder is left out: it could lead anywhere. */
export async function loginParts(login: ToolLogin, home: string): Promise<LoginPart[]> {
  const folder = await loginFolder(login, home);
  if (folder === null) return [];
  const { places: [place], read, renew } = TOOL_LOGINS[login];
  const parts = [...read.map(name => ({ name, renews: false })), ...renew.map(name => ({ name, renews: true }))];
  return (await Promise.all(parts.map(async ({ name, renews }): Promise<LoginPart[]> => {
    const source = join(folder, name), found = await lstat(source).catch(() => null);
    if (!found || !(renews ? found.isDirectory() : found.isFile()) || await realpath(source) !== source) return [];
    return [{ place: join(place, name), source, renews }];
  }))).flat();
}
