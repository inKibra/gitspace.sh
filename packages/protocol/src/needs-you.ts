// What waits for a person in Settings, as `needsYou.list` answers it (`settings`): the one list that Settings › Needs you,
// the band on each page, the counts in the menu and the Inbox's cards are cut from. A row is read from its cause at
// every read, so it goes when its cause does, whoever dealt with it.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** The Settings pages a row can be fixed on. `project-sites` is a page of the settings of the project the row names. */
export const NEED_PAGES = [
  'my-inference', 'my-plugins', 'my-browsers', 'my-secrets', 'my-scripts', 'my-machines', 'my-people',
  'people', 'inference', 'plugins', 'browsers', 'secrets', 'approved-scripts', 'machines', 'machine-profiles', 'team-slack', 'github', 'project-sites',
] as const;
export type NeedPage = (typeof NEED_PAGES)[number];

/** A row's button. `does`: what its page opens for it (`?do=`), a dialog or a panel; an address never changes anything
 * by itself, since it can be sent to somebody. */
const NeedActionCodec = wire.object({ label: wire.string, does: wire.string });

/** One row. `id` names what is asked, the same at every read. `page`: where the reader fixes it. `item`: the row it
 * marks there. `projectIds`: what it is about, null for no project in particular. `note`: what somebody wrote or
 * answered. `ask`: the reader's own secret `name` for a project, typed in the row itself. `waitsFor`: whom the reader
 * asked and still waits for; such a row is in no count. `workspace`: the one an action that `does` `workspace` opens. */
export const SettingsNeedCodec = wire.object({
  id: wire.string, page: wire.enum(NEED_PAGES), item: wire.nullable(wire.string), projectIds: wire.nullable(wire.array(wire.string)), since: wire.nullable(wire.string),
  title: wire.string, text: wire.string, note: wire.nullable(wire.string),
  action: NeedActionCodec, more: wire.nullable(NeedActionCodec),
  ask: wire.nullable(wire.object({ projectId: wire.string, name: wire.string })), waitsFor: wire.nullable(wire.string),
  workspace: wire.nullable(wire.object({ projectId: wire.string, workspaceId: wire.string })),
});
export type SettingsNeed = InputOf<typeof SettingsNeedCodec>;

/** The parts of the list that could not be read just now, named as a person knows them. */
export const NEED_PARTS = ['people', 'scripts', 'secrets', 'browsers', 'plugins', 'machines', 'inference', 'GitHub', 'approvals'] as const;
export type NeedPart = (typeof NEED_PARTS)[number];
