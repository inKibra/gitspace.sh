// The team's inference profiles in the credential vault (`inferenceProfileTables`): what each holds, which one is the
// default, which one each project uses, what the assistant answers with, and people's own models for roles.
//
// A profile is stored twice. `profile_json` keeps the form the releases before the four providers read and write, so an
// account can go back to one; `four_provider_json` holds what the profile is, with the former settings as they were
// written beside it. When a former release has changed `profile_json` since (its revision differs), its edits are taken
// over what is held (`reconcile`).
import { z } from 'zod';
import { connectionProvider } from '@gitspace/protocol-runtime/model-providers';
import { BUILT_IN_MODEL_ROLES, DEFAULT_INFERENCE_PROFILE_ID, inferenceProfileSchema, inferenceSettingsSchema, isRecord, parseModelRoleSelector, serviceSelectorsOf, standIn, type InferenceProfile } from '@gitspace/protocol/inference';
import {
  SAME_AS_PROJECT, allowsProvider, formerSettings, personalKinds, personModelInputSchema, personModelSchema, profileCreateInputSchema, profileDefaultInputSchema, profileFormSchema,
  profileProjectInputSchema, profileSaveInputSchema, roleChangeInputSchema, rootSettings, upgradedSettings, withFormerEdits,
  type ModelIds, type PersonModel, type ProfileForm, type TeamInference,
} from '@gitspace/protocol/inference-profiles';

type Settings = InferenceProfile['settings'];
const heldFormSchema = profileFormSchema.extend({ revision: z.number().int().nonnegative(), former: inferenceSettingsSchema });
const selectorsSchema = z.union([z.string(), z.array(z.string())]);
const strings = (value: unknown): string[] => z.array(z.string()).catch([]).parse(value);

export type ProfileWrite<T> = { status: 'ok'; value: T } | { status: 'conflict'; resource: 'inference-profile' | 'inference-assignment'; expected: number; actual: number };
type ProfileRow = { profile_id: string; profile_json: string; four_provider_json: string | null };

/** The columns and tables this release adds; the ones before it leave them alone. */
export function inferenceProfileTables(sql: SqlStorage): void {
  const columns = (table: string) => new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(column => column.name));
  const profiles = columns('inference_profiles');
  if (!profiles.has('four_provider_json')) sql.exec('ALTER TABLE inference_profiles ADD COLUMN four_provider_json TEXT');
  // The first profile is never `deleted_at`: a former release gives it to every new project.
  if (!profiles.has('hidden_since')) sql.exec('ALTER TABLE inference_profiles ADD COLUMN hidden_since TEXT');
  // 1: the project uses whichever profile is the default; null: assigned by a release that could not say.
  if (!columns('inference_assignments').has('follows_default')) sql.exec('ALTER TABLE inference_assignments ADD COLUMN follows_default INTEGER');
  sql.exec(`CREATE TABLE IF NOT EXISTS inference_team_choices (id INTEGER PRIMARY KEY CHECK (id = 1), default_profile_id TEXT NOT NULL, assistant_profile_id TEXT, assistant_model TEXT)`);
  sql.exec('INSERT OR IGNORE INTO inference_team_choices(id, default_profile_id) VALUES (1, ?)', DEFAULT_INFERENCE_PROFILE_ID);
  // The model the assistant has of its own where it goes on, as a JSON list of selectors (`namedModel`).
  if (!columns('inference_team_choices').has('assistant_then')) sql.exec('ALTER TABLE inference_team_choices ADD COLUMN assistant_then TEXT');
  // `project_id` '' is everywhere.
  sql.exec('CREATE TABLE IF NOT EXISTS person_role_models (principal_id TEXT NOT NULL, project_id TEXT NOT NULL, role TEXT NOT NULL, model TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (principal_id, project_id, role))');
}

export class InferenceProfileStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly hooks: { changed(): void; knownProviders(): readonly string[]; modelIds: ModelIds }) {}
  private get sql(): SqlStorage { return this.storage.sql; }

  /** Takes what a former release wrote: profiles it made or edited, projects it assigned, profiles it deleted, and
   * providers it connected where every model was allowed. Runs as the vault opens and once its first profile is
   * migrated; it changes nothing when nothing was written. `unused`: no release has set a profile up yet, so the first
   * one is a new profile, where people's own accounts pay first. */
  reconcile(unused = false): void {
    this.storage.transactionSync(() => {
      const credentials = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inference_credentials'").toArray().length > 0;
      for (const row of this.sql.exec<ProfileRow>('SELECT profile_id, profile_json, four_provider_json FROM inference_profiles WHERE deleted_at IS NULL').toArray()) {
        try {
          const former = inferenceProfileSchema.parse(JSON.parse(row.profile_json));
          const held = row.four_provider_json === null ? null : heldFormSchema.parse(JSON.parse(row.four_provider_json));
          const connected = credentials ? this.connected(row.profile_id) : [];
          // An empty list allowed whatever was connected, and is still empty there only while nobody chose here.
          const open = (settings: Settings): Settings => {
            const missing = strings(rootSettings(former.settings).enabledModels).length ? [] : connected.filter(provider => !allowsProvider(settings, provider));
            return missing.length ? { ...settings, enabledModels: [...strings(settings.enabledModels), ...missing.map(provider => `${provider}/*`)] } : settings;
          };
          if (held?.revision === former.revision && open(held.settings) === held.settings) continue;
          if (held === null) {
            const upgraded = upgradedSettings(former.settings, this.reached(connected, former.settings), this.hooks.modelIds), { providers: _none, ...ownFirst } = upgraded;
            const settings = unused && !connected.length && !Object.keys(rootSettings(former.settings)).length ? ownFirst : upgraded;
            this.write(former, { settings, roleNotes: {}, ownModels: true }, { form: settings, former: former.settings });
          } else {
            const settings = open(withFormerEdits(held.settings, held.former, former.settings, this.reached(connected, former.settings), this.hooks.modelIds));
            this.write(former, { settings, roleNotes: held.roleNotes, ownModels: held.ownModels }, { form: settings, former: former.settings });
          }
        } catch (error) {
          // One unreadable profile must not keep the vault, and with it the team, from opening.
          console.error(JSON.stringify({ event: 'inference_profile_unreadable', profileId: row.profile_id, message: error instanceof Error ? error.message : String(error) }));
        }
      }
      const team = this.choices();
      const present = this.sql.exec<{ profile_id: string }>('SELECT profile_id FROM inference_profiles WHERE deleted_at IS NULL').toArray().map(({ profile_id }) => profile_id);
      if (!present.includes(team.default_profile_id)) this.sql.exec('UPDATE inference_team_choices SET default_profile_id = ? WHERE id = 1', DEFAULT_INFERENCE_PROFILE_ID);
      if (team.assistant_profile_id !== null && !present.includes(team.assistant_profile_id)) this.sql.exec('UPDATE inference_team_choices SET assistant_profile_id = NULL, assistant_model = NULL WHERE id = 1');
      const chosen = this.defaultProfileId();
      // A project it gave the first profile has no profile of its own; one it moved elsewhere no longer follows.
      this.sql.exec('UPDATE inference_assignments SET follows_default = 1, profile_id = ?1, revision = revision + (profile_id != ?1) WHERE follows_default IS NULL AND profile_id IN (?1, ?2)', chosen, DEFAULT_INFERENCE_PROFILE_ID);
      this.sql.exec('UPDATE inference_assignments SET follows_default = 0 WHERE follows_default IS NULL OR (follows_default = 1 AND profile_id != ?)', chosen);
      this.sql.exec('UPDATE inference_profiles SET hidden_since = NULL WHERE hidden_since IS NOT NULL AND (profile_id = ? OR profile_id IN (SELECT profile_id FROM inference_assignments))', chosen);
    });
  }

  /** `connected`, and the providers of people's own accounts that a former release's settings let pay. */
  private reached(connected: readonly string[], former: Settings): string[] {
    return [...new Set([...connected, ...(personalKinds(former) ?? []).flatMap(kind => {
      const split = kind.lastIndexOf(':');
      return split <= 0 ? [] : [connectionProvider(kind.slice(0, split), kind.slice(split + 1) === 'subscription' ? 'oauth' : 'api_key')];
    })])];
  }

  /** The providers a profile has accounts of, turned off ones too, a company's subscription before its API. OpenAI's
   * former Codex sign-in runs nothing any more. */
  private connected(profileId: string): string[] {
    const rows = this.sql.exec<{ provider: string; expires_at: number }>("SELECT provider, expires_at FROM inference_credentials WHERE profile_id = ? AND provider != 'openai-codex' ORDER BY expires_at = 0, rowid", profileId).toArray();
    return [...new Set(rows.map(row => connectionProvider(row.provider, row.expires_at === 0 ? 'api_key' : 'oauth')))];
  }

  private write(former: InferenceProfile, form: ProfileForm, last: { form: Settings; former: Settings }): void {
    const settings = formerSettings(form.settings, this.hooks.knownProviders, last);
    this.sql.exec('UPDATE inference_profiles SET profile_json = ?, four_provider_json = ? WHERE profile_id = ?',
      JSON.stringify({ ...former, settings }), JSON.stringify({ ...form, revision: former.revision, former: settings }), former.id);
  }

  private choices(): { default_profile_id: string; assistant_profile_id: string | null; assistant_model: string | null; assistant_then: string | null } {
    return this.sql.exec<{ default_profile_id: string; assistant_profile_id: string | null; assistant_model: string | null; assistant_then: string | null }>('SELECT default_profile_id, assistant_profile_id, assistant_model, assistant_then FROM inference_team_choices WHERE id = 1').one();
  }
  defaultProfileId(): string { return this.choices().default_profile_id; }

  private row(profileId: string): ProfileRow {
    const row = this.sql.exec<ProfileRow>('SELECT profile_id, profile_json, four_provider_json FROM inference_profiles WHERE profile_id = ? AND deleted_at IS NULL AND hidden_since IS NULL', profileId).toArray()[0];
    if (!row) throw new Error('Inference profile is unavailable');
    return row;
  }
  private read(row: ProfileRow): { former: InferenceProfile; held: z.infer<typeof heldFormSchema> } {
    if (row.four_provider_json === null) throw new Error('This inference profile could not be read by this release');
    return { former: inferenceProfileSchema.parse(JSON.parse(row.profile_json)), held: heldFormSchema.parse(JSON.parse(row.four_provider_json)) };
  }
  /** What a profile holds. */
  form(profileId: string): ProfileForm {
    const { settings, roleNotes, ownModels } = this.read(this.row(profileId)).held;
    return { settings, roleNotes, ownModels };
  }

  team(): TeamInference {
    const { default_profile_id, assistant_profile_id, assistant_model, assistant_then } = this.choices();
    return {
      revision: this.sql.exec<{ revision: number }>('SELECT revision FROM inference_migration WHERE id = 1').one().revision,
      defaultProfileId: default_profile_id,
      profiles: this.sql.exec<ProfileRow>('SELECT profile_id, profile_json, four_provider_json FROM inference_profiles WHERE deleted_at IS NULL AND hidden_since IS NULL AND four_provider_json IS NOT NULL ORDER BY rowid').toArray().map(row => {
        const { former, held: { settings, roleNotes, ownModels } } = this.read(row);
        return { id: former.id, name: former.name, revision: former.revision, updatedAt: former.updatedAt, settings, roleNotes, ownModels };
      }),
      assignments: this.sql.exec<{ project_id: string; profile_id: string; revision: number; follows_default: number | null }>('SELECT project_id, profile_id, revision, follows_default FROM inference_assignments ORDER BY project_id').toArray()
        .map(row => ({ projectId: row.project_id, profileId: row.profile_id, revision: row.revision, followsDefault: row.follows_default === 1 })),
      assistant: { profileId: assistant_profile_id, model: assistant_model, then: assistant_model === null || assistant_then === null ? [] : serviceSelectorsOf(JSON.parse(assistant_then)) },
    };
  }

  /** Gives a new project the team's default; false when it had a profile. */
  assignNew(projectId: string): boolean {
    return this.sql.exec('INSERT OR IGNORE INTO inference_assignments(project_id, profile_id, revision, follows_default) VALUES (?, ?, 0, 1)', projectId, this.defaultProfileId()).rowsWritten > 0;
  }

  private refuseName(name: string, except: string | null): void {
    if (this.team().profiles.some(profile => profile.id !== except && profile.name.toLowerCase() === name.toLowerCase())) throw new Error('Another inference profile has that name.');
  }
  private insert(name: string, form: ProfileForm, copied: { form: Settings; former: Settings } = { form: {}, former: {} }): string {
    const now = new Date().toISOString(), id = crypto.randomUUID();
    const former: InferenceProfile = { version: 1, id, name, revision: 0, settings: {}, createdAt: now, updatedAt: now };
    this.sql.exec('INSERT INTO inference_profiles(profile_id, profile_json, credential_generation) VALUES (?, ?, 0)', id, JSON.stringify(former));
    this.write(former, form, copied);
    return id;
  }
  private use(projectId: string, profileId: string | null): void {
    this.sql.exec('UPDATE inference_assignments SET profile_id = ?, follows_default = ?, revision = revision + 1 WHERE project_id = ?', profileId ?? this.defaultProfileId(), profileId === null ? 1 : 0, projectId);
  }

  create(input: unknown): string {
    const { name, form, projectIds } = profileCreateInputSchema.parse(input);
    return this.storage.transactionSync(() => {
      this.refuseName(name, null);
      const id = this.insert(name, form);
      for (const projectId of projectIds) this.use(projectId, id);
      this.hooks.changed();
      return id;
    });
  }
  /** A copy of `sourceProfileId`'s form (null: the default's), as releases before this one made a profile. */
  copy(name: string, sourceProfileId: string | null): void {
    this.storage.transactionSync(() => {
      const { settings, roleNotes, ownModels, former } = this.read(this.row(sourceProfileId ?? this.defaultProfileId())).held;
      this.insert(name, { settings, roleNotes, ownModels }, { form: settings, former });
      this.hooks.changed();
    });
  }

  /** Runs `change` on a profile at `expected` and keeps what it returns, a revision further. */
  private edit(profileId: string, expected: number, change: (current: { former: InferenceProfile; form: ProfileForm; shown: Settings }) => { name?: string; form: ProfileForm; former?: Settings }): ProfileWrite<void> {
    return this.storage.transactionSync(() => {
      const { former, held } = this.read(this.row(profileId));
      if (former.revision !== expected) return { status: 'conflict', resource: 'inference-profile', expected, actual: former.revision };
      const { settings, roleNotes, ownModels } = held;
      const next = change({ former, form: { settings, roleNotes, ownModels }, shown: held.former });
      const last = next.former ? { form: next.form.settings, former: next.former } : { form: held.settings, former: held.former };
      this.write({ ...former, name: next.name ?? former.name, revision: former.revision + 1, updatedAt: new Date().toISOString() }, next.form, last);
      this.hooks.changed();
      return { status: 'ok', value: undefined };
    });
  }
  save(input: unknown): ProfileWrite<void> {
    const { profileId, expectedRevision, name, form } = profileSaveInputSchema.parse(input);
    return this.edit(profileId, expectedRevision, ({ former }) => {
      if (name !== former.name) this.refuseName(name, profileId);
      return { name, form };
    });
  }
  /** A save by a tab or client of a former release, over the form it was shown. */
  saveFormer(input: { profileId: string; expectedRevision: number; name: string; settings: Settings }): ProfileWrite<void> {
    return this.edit(input.profileId, input.expectedRevision, ({ form, shown }) =>
      ({ name: input.name, former: input.settings, form: { ...form, settings: withFormerEdits(form.settings, shown, input.settings, this.reached(this.connected(input.profileId), input.settings), this.hooks.modelIds) } }));
  }
  /** Puts a provider the team just connected on the profile's list, whole, when the list has nothing of it: somebody who
   * may change the list connected it there. */
  allowConnected(profileId: string, company: string, type: 'oauth' | 'api_key'): void {
    const { former, held } = this.read(this.row(profileId)), provider = connectionProvider(company, type);
    if (allowsProvider(held.settings, provider)) return;
    const listed = z.array(z.string()).parse(held.settings.enabledModels);
    this.edit(profileId, former.revision, ({ form }) => ({ form: { ...form, settings: { ...form.settings, enabledModels: [...listed, `${provider}/*`] } } }));
  }

  /** Renames a role a profile added, or deletes it (`to` null), with all that names it here; answers the projects whose
   * automations may name it. */
  changeRole(input: unknown): ProfileWrite<string[]> {
    const { profileId, expectedRevision, role, to } = roleChangeInputSchema.parse(input);
    if (BUILT_IN_MODEL_ROLES.some(builtIn => builtIn === role)) throw new Error('Every profile has this role: it can’t be renamed or deleted.');
    const projects = this.team().assignments.filter(assignment => assignment.profileId === profileId).map(({ projectId }) => projectId);
    const written = this.edit(profileId, expectedRevision, ({ form }) => {
      const settings = rootSettings(form.settings), roles = isRecord(settings.modelRoles) ? settings.modelRoles : {}, limits = isRecord(settings.contextLimits) ? settings.contextLimits : {};
      const named = new Set([...BUILT_IN_MODEL_ROLES, 'main', ...Object.keys(roles), ...Object.keys(form.roleNotes)]);
      if (!Object.hasOwn(roles, role) && !Object.hasOwn(form.roleNotes, role)) throw new Error('This profile has no such role.');
      if (to !== null && named.has(to)) throw new Error('This profile has a role with that name.');
      const moved = <T>(entries: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(entries).flatMap(([id, value]) => id !== role ? [[id, value]] : to === null ? [] : [[to, value]]));
      const selector = (value: string) => {
        const { selector: name, thinking, standIn: only } = parseModelRoleSelector(value);
        if (name !== `pi/${role}` && name !== `@${role}`) return value;
        const next = `pi/${to ?? 'default'}${thinking === null ? '' : `:${thinking}`}`;
        return only ? standIn(next) : next;
      };
      // Main has nothing to fall back to in place of a deleted role.
      const chain = (id: string, value: z.infer<typeof selectorsSchema>) => typeof value === 'string' ? selector(value) : [...new Set(value.map(selector))].filter(name => id !== 'default' || parseModelRoleSelector(name).selector !== 'pi/default');
      const modelRoles = Object.fromEntries(Object.entries(moved(roles)).map(([id, value]) => [id, chain(id, selectorsSchema.parse(value))]));
      return { form: { ...form, roleNotes: moved(form.roleNotes), settings: inferenceSettingsSchema.parse({ ...settings, modelRoles, ...(settings.contextLimits === undefined ? {} : { contextLimits: moved(limits) }) }) } };
    });
    if (written.status === 'conflict') return written;
    if (to !== null) this.renameChoices(profileId, role, to, projects);
    return { status: 'ok', value: projects };
  }
  /** People's choices for a renamed role follow it. One they made everywhere goes on counting where another profile has
   * a role of the old name. */
  private renameChoices(profileId: string, role: string, to: string, projects: readonly string[]): void {
    this.storage.transactionSync(() => {
      const places = JSON.stringify(['', ...projects]), kept = this.team().profiles.some(profile => profile.id !== profileId && isRecord(profile.settings.modelRoles) && Object.hasOwn(profile.settings.modelRoles, role));
      this.sql.exec('INSERT OR IGNORE INTO person_role_models(principal_id, project_id, role, model, updated_at) SELECT principal_id, project_id, ?, model, updated_at FROM person_role_models WHERE role = ? AND project_id IN (SELECT value FROM json_each(?))', to, role, places);
      this.sql.exec("DELETE FROM person_role_models WHERE role = ? AND project_id IN (SELECT value FROM json_each(?)) AND (project_id != '' OR ?)", role, places, kept ? 0 : 1);
    });
  }

  setDefault(input: unknown): void {
    const { profileId } = profileDefaultInputSchema.parse(input);
    this.storage.transactionSync(() => {
      this.row(profileId);
      if (this.defaultProfileId() === profileId) return;
      this.sql.exec('UPDATE inference_team_choices SET default_profile_id = ?, assistant_model = CASE WHEN assistant_profile_id IS NULL THEN NULL ELSE assistant_model END WHERE id = 1', profileId);
      // A project given this profile by itself follows the default from now on, as its page says.
      this.sql.exec('UPDATE inference_assignments SET follows_default = 1, profile_id = ?1, revision = revision + 1 WHERE follows_default = 1 OR profile_id = ?1', profileId);
      this.hooks.changed();
    });
  }
  setProject(input: unknown): ProfileWrite<void> {
    const { projectId, profileId, expectedRevision } = profileProjectInputSchema.parse(input);
    return this.storage.transactionSync(() => {
      if (profileId !== null) this.row(profileId);
      if (this.sql.exec('SELECT project_id FROM inference_deleted_projects WHERE project_id = ?', projectId).toArray().length) throw new Error('Project has been deleted');
      const current = this.sql.exec<{ revision: number }>('SELECT revision FROM inference_assignments WHERE project_id = ?', projectId).toArray()[0];
      if (!current) throw new Error('Project inference assignment is unavailable');
      if (current.revision !== expectedRevision) return { status: 'conflict', resource: 'inference-assignment', expected: expectedRevision, actual: current.revision };
      this.use(projectId, profileId === this.defaultProfileId() ? null : profileId);
      this.hooks.changed();
      return { status: 'ok', value: undefined };
    });
  }
  /** Deletes a profile that is not the default: its projects and the assistant follow the default, and its connections
   * are turned off. */
  remove(profileId: string, expected: number): ProfileWrite<void> {
    return this.storage.transactionSync(() => {
      const { former } = this.read(this.row(profileId));
      if (former.revision !== expected) return { status: 'conflict', resource: 'inference-profile', expected, actual: former.revision };
      if (this.defaultProfileId() === profileId) throw new Error('The team’s default profile can’t be deleted. Make another one the default first.');
      this.sql.exec('UPDATE inference_assignments SET profile_id = ?, follows_default = 1, revision = revision + 1 WHERE profile_id = ?', this.defaultProfileId(), profileId);
      this.sql.exec('UPDATE inference_team_choices SET assistant_profile_id = NULL, assistant_model = NULL WHERE assistant_profile_id = ?', profileId);
      this.sql.exec(`UPDATE inference_profiles SET ${profileId === DEFAULT_INFERENCE_PROFILE_ID ? 'hidden_since' : 'deleted_at'} = ?, credential_generation = credential_generation + 1 WHERE profile_id = ?`, new Date().toISOString(), profileId);
      this.sql.exec("UPDATE inference_credentials SET state = 'disabled' WHERE profile_id = ?", profileId);
      this.hooks.changed();
      return { status: 'ok', value: undefined };
    });
  }

  /** `model` as a former release names it, at each provider the default profile is connected to that it may mean. */
  namedModel(model: string): readonly string[] {
    return serviceSelectorsOf(upgradedSettings({ visionFallback: model }, this.connected(this.defaultProfileId()), this.hooks.modelIds).visionFallback);
  }
  /** `then`: where the assistant's own model goes on when the first provider of it has run out. */
  setAssistant(profileId: string | null, model: string | null, then: readonly string[] = []): void {
    if (profileId !== null) this.row(profileId);
    this.sql.exec('UPDATE inference_team_choices SET assistant_profile_id = ?, assistant_model = ?, assistant_then = ? WHERE id = 1', profileId, model, then.length ? JSON.stringify(then) : null);
    this.hooks.changed();
  }

  personModels(principalId: string): PersonModel[] {
    return this.sql.exec<{ project_id: string; role: string; model: string }>('SELECT project_id, role, model FROM person_role_models WHERE principal_id = ? ORDER BY project_id, role', principalId).toArray()
      .map(row => personModelSchema.parse({ projectId: row.project_id || null, role: row.role, model: row.model }));
  }
  setPersonModel(principalId: string, input: unknown): PersonModel[] {
    const { projectId, role, model } = personModelInputSchema.parse(input);
    if (model === null) this.sql.exec('DELETE FROM person_role_models WHERE principal_id = ? AND project_id = ? AND role = ?', principalId, projectId ?? '', role);
    else this.sql.exec('INSERT INTO person_role_models(principal_id, project_id, role, model, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal_id, project_id, role) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at', principalId, projectId ?? '', role, model, new Date().toISOString());
    return this.personModels(principalId);
  }
  forgetPerson(principalId: string): void { this.sql.exec('DELETE FROM person_role_models WHERE principal_id = ?', principalId); }
  /** The models `principalId` chose for roles in a project that uses `profileId`, by role; none where the profile does
   * not let people choose. */
  choicesIn(principalId: string, projectId: string, profileId: string): Record<string, string> {
    if (!this.form(profileId).ownModels) return {};
    const all = this.personModels(principalId), at = (place: string | null) => all.filter(choice => choice.projectId === place).map(({ role, model }) => [role, model]);
    return Object.fromEntries([...new Map([...at(null), ...at(projectId)].map(([role, model]) => [role, model]))].filter((entry): entry is [string, string] => entry[1] !== SAME_AS_PROJECT));
  }
}
