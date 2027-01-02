// What agents are told of a machine of their workspace that is offline, or back: with their next request, once, however
// often it came and went meanwhile. Nothing is written into a conversation that nobody works in.
import type { Addendum } from '@gitspace/runtime-core';
import { z } from 'zod';

/** A deploy or network blip drops a machine for seconds: an absence is told only once it lasts this long. */
const TOLD_AFTER_MS = 60_000;
const ABSENCES = 'presence.offline';
const AbsencesSchema = z.record(z.string(), z.object({ since: z.number() }));

async function absences(storage: DurableObjectStorage): Promise<z.infer<typeof AbsencesSchema>> {
  return AbsencesSchema.catch({}).parse(await storage.get(ABSENCES) ?? {});
}

/** Keeps since when `machineId` is offline, or that it is back. */
export async function recordPresence(storage: DurableObjectStorage, machineId: string, connected: boolean): Promise<void> {
  const { [machineId]: known, ...others } = await absences(storage);
  await storage.put(ABSENCES, connected ? others : { ...others, [machineId]: known ?? { since: Date.now() } });
}

/** The addenda on `machines`, those attached to the workspace, for a conversation that was `told` these versions. */
export async function absenceAddenda(storage: DurableObjectStorage, machines: readonly string[], told: Readonly<Record<string, string>>, labelOf: (machineId: string) => Promise<string>): Promise<Addendum[]> {
  const away = await absences(storage), now = Date.now();
  return (await Promise.all([...new Set(machines)].map(async (machineId): Promise<Addendum[]> => {
    const key = `machine:${machineId}`, since = away[machineId]?.since, known = told[key] === 'offline';
    if (since !== undefined && (known || since + TOLD_AFTER_MS <= now)) return [{ key, version: 'offline', text: `Machine ${await labelOf(machineId)} is offline. Commands on it fail until it reconnects; attach another machine if this work cannot wait.` }];
    return since === undefined && known ? [{ key, version: 'online', text: `Machine ${await labelOf(machineId)} is back online; commands can run on it again.` }] : [];
  }))).flat();
}
