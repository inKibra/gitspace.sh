// A project's test people and its pretend sign-in, kept by the project's object. What a workspace makes of them (their
// addresses, the pretend Google, the variables its commands get) is `pretend-google.ts`.
import { GOOGLE_NAMES, testPersonId, type GoogleNames, type TestPeopleChange } from '@gitspace/protocol/test-people';
import { BundleTerminalSectionSchema } from '@gitspace/protocol-environment';
import { z } from 'zod';

const MOST_PEOPLE = 50;
const NamesSchema = z.strictObject({ id: z.string(), secret: z.string(), issuer: z.string() });
export interface StoredTestPeople { people: { id: string; name: string; role: string }[]; google: { on: boolean; names: GoogleNames } }

export class ProjectTestPeople {
  /** `changed` runs after every write. */
  constructor(private readonly storage: DurableObjectStorage, private readonly changed: () => void) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS test_people(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, added_by TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pretend_google(id INTEGER PRIMARY KEY CHECK(id=1), is_on INTEGER NOT NULL, names_json TEXT NOT NULL);
    `);
  }

  get(): StoredTestPeople {
    const google = this.storage.sql.exec<{ is_on: number; names_json: string }>('SELECT is_on,names_json FROM pretend_google').toArray()[0];
    return {
      people: this.storage.sql.exec<{ id: string; name: string; role: string }>('SELECT id,name,role FROM test_people ORDER BY at,id').toArray(),
      google: google ? { on: google.is_on === 1, names: NamesSchema.parse(JSON.parse(google.names_json)) } : { on: true, names: GOOGLE_NAMES },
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
      const names = NamesSchema.parse(change.names), all = Object.values(names);
      // The names a project's own command environment may have, but for the secret's: this one isn't one.
      if (new Set(all).size !== all.length) throw new Error('The three variables need three names');
      for (const name of [names.id, names.issuer]) if (!BundleTerminalSectionSchema.safeParse({ env: { [name]: '' } }).success) throw new Error(`${name || 'An empty name'} can’t be the name of a variable`);
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(names.secret) || names.secret === 'PATH' || names.secret.startsWith('GITSPACE_')) throw new Error(`${names.secret || 'An empty name'} can’t be the name of a variable`);
      this.storage.sql.exec('INSERT INTO pretend_google(id,is_on,names_json) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET is_on=excluded.is_on,names_json=excluded.names_json', change.on ? 1 : 0, JSON.stringify(names));
    }
    this.changed();
  }
}
