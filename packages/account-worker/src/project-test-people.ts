// A project's test people and its pretend sign-ins, kept by the project's object. What a workspace makes of them (their
// addresses, the pretend providers, the variables its commands get) is `pretend-sign-ins.ts`.
import { SIGN_IN_PROVIDERS, testPersonId, type SignInNames, type SignInProvider, type TestPeopleChange } from '@gitspace/protocol/test-people';
import { BundleTerminalSectionSchema } from '@gitspace/protocol-environment';
import { z } from 'zod';

const MOST_PEOPLE = 50;
const NamesSchema = z.strictObject({ id: z.string(), secret: z.string(), issuer: z.string() });
export interface StoredTestPeople { people: { id: string; name: string; role: string }[]; providers: SignInProvider[] }

export class ProjectTestPeople {
  /** `changed` runs after every write. */
  constructor(private readonly storage: DurableObjectStorage, private readonly changed: () => void) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS test_people(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, added_by TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pretend_providers(provider TEXT PRIMARY KEY, is_on INTEGER NOT NULL, names_json TEXT NOT NULL);
    `);
    // One-time: the pretend Google was the only one, with a table of its own.
    if (storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='pretend_google'").toArray().length > 0) {
      storage.sql.exec("INSERT OR IGNORE INTO pretend_providers(provider,is_on,names_json) SELECT 'google',is_on,names_json FROM pretend_google; DROP TABLE pretend_google");
    }
  }

  get(): StoredTestPeople {
    const rows = this.storage.sql.exec<{ provider: string; is_on: number; names_json: string }>('SELECT provider,is_on,names_json FROM pretend_providers').toArray();
    return {
      people: this.storage.sql.exec<{ id: string; name: string; role: string }>('SELECT id,name,role FROM test_people ORDER BY at,id').toArray(),
      providers: SIGN_IN_PROVIDERS.map(({ id, on, names }) => {
        const row = rows.find(({ provider }) => provider === id);
        return row ? { id, on: row.is_on === 1, names: NamesSchema.parse(JSON.parse(row.names_json)) } : { id, on, names };
      }),
    };
  }
  change(change: TestPeopleChange, by: string): void {
    const { people } = this.get();
    if (change.kind === 'add') {
      const name = change.name.trim(), role = change.role.trim(), id = testPersonId(name);
      if (id === '' || name.length > 60) throw new Error('A test person needs a name of at most 60 characters, with a letter or number of the Latin alphabet in it');
      if (role.length > 60) throw new Error('A role has at most 60 characters');
      if (people.some((person) => person.id === id)) throw new Error(`There is a test person called ${name} already`);
      if (people.length >= MOST_PEOPLE) throw new Error(`A project has at most ${MOST_PEOPLE} test people`);
      this.storage.sql.exec('INSERT INTO test_people(id,name,role,added_by,at) VALUES(?,?,?,?,?)', id, name, role, by, new Date().toISOString());
    } else if (change.kind === 'remove') {
      this.storage.sql.exec('DELETE FROM test_people WHERE id=?', change.id);
    } else {
      const names = NamesSchema.parse(change.names);
      this.checkNames(change.id, names);
      this.storage.sql.exec('INSERT INTO pretend_providers(provider,is_on,names_json) VALUES(?,?,?) ON CONFLICT(provider) DO UPDATE SET is_on=excluded.is_on,names_json=excluded.names_json', change.id, change.on ? 1 : 0, JSON.stringify(names));
    }
    this.changed();
  }

  /** Refuses names a variable can't have, and one that another variable has already, of this provider or of another. */
  private checkNames(provider: SignInProvider['id'], names: SignInNames): void {
    const all = Object.values(names);
    // The names a project's own command environment may have, but for the secret's: this one isn't one.
    if (new Set(all).size !== all.length) throw new Error('The three variables need three names');
    for (const name of [names.id, names.issuer]) if (!BundleTerminalSectionSchema.safeParse({ env: { [name]: '' } }).success) throw new Error(`${name || 'An empty name'} can’t be the name of a variable`);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(names.secret) || names.secret === 'PATH' || names.secret.startsWith('GITSPACE_')) throw new Error(`${names.secret || 'An empty name'} can’t be the name of a variable`);
    for (const other of this.get().providers) {
      const taken = other.id === provider ? undefined : Object.values(other.names).find((name) => all.includes(name));
      if (taken !== undefined) throw new Error(`${taken} is a variable of ${SIGN_IN_PROVIDERS.find(({ id }) => id === other.id)?.name ?? other.id} already`);
    }
  }
}
