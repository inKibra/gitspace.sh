import { z } from 'zod';
import { GitLfsObjectSchema, type GitLfsObject } from '@gitspace/protocol-workspace';
import { GIT_RECORD_LIMIT, gitFolderFile, whenNoFile, type GitFolderFile } from './checkout-files.js';

const Inventory = z.object({ version: z.literal(1), head: z.string().regex(/^[a-f0-9]{40,64}$/u), objects: z.array(GitLfsObjectSchema) });
type Git = (root: string, args: string[]) => Promise<Uint8Array>;

/** What an inventory holds. One that is absent, unreadable or no file of the checkout's is made again. */
async function readInventory<T>({ files, path }: GitFolderFile, schema: z.ZodType<T>): Promise<T | undefined> {
  const stored = await files.readText(path, GIT_RECORD_LIMIT).catch(whenNoFile);
  if (stored === null) return undefined;
  try { return schema.safeParse(JSON.parse(stored)).data; }
  catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The saved ancestor boundary avoids revisiting unchanged history, including deleted paths. */
export async function committedLfsInventory(root: string, head: string | null, git: Git, scan: (root: string, revisions: string[]) => Promise<Map<string, GitLfsObject>>) {
  if (!head) return new Map<string, GitLfsObject>();
  const inventory = await gitFolderFile(root, 'gitspace-lfs-inventory.json');
  const previous = await readInventory(inventory, Inventory);
  if (previous?.head === head) return new Map(previous.objects.map(object => [object.oid, object]));
  let ancestor = false;
  if (previous) {
    try { await git(root, ['merge-base', '--is-ancestor', previous.head, head]); ancestor = true; } catch { /* Rewrite or missing ancestor requires one complete rescan. */ }
  }
  const objects = new Map<string, GitLfsObject>(ancestor && previous ? previous.objects.map(object => [object.oid, object]) : []);
  for (const [oid, object] of await scan(root, ancestor && previous ? [head, `^${previous.head}`] : [head])) objects.set(oid, object);
  await inventory.files.write(inventory.path, JSON.stringify({ version: 1, head, objects: [...objects.values()] }));
  return objects;
}

const OriginInventory = z.object({
  version: z.literal(1),
  identity: z.string(),
  attempted: z.array(GitLfsObjectSchema),
  confirmed: z.array(GitLfsObjectSchema),
});

/** Local discovery classifications survive process restarts; only acknowledged positives are saved. */
export async function originLfsInventory(root: string, identity: string) {
  const inventory = await gitFolderFile(root, 'gitspace-lfs-origin-inventory.json');
  const stored = await readInventory(inventory, OriginInventory);
  const previous = stored?.identity === identity ? stored : undefined;
  const attempted = new Map(previous?.attempted.map(object => [object.oid, object]) ?? []);
  const confirmed = new Map(previous?.confirmed.map(object => [object.oid, object]) ?? []);
  return {
    attempted, confirmed,
    async save() {
      await inventory.files.write(inventory.path, JSON.stringify({ version: 1, identity, attempted: [...attempted.values()], confirmed: [...confirmed.values()] }));
    },
  };
}
