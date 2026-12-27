// Loaded before a package's tests (its `bunfig.toml`). Whoever runs them has real logins in their home folder, and tests
// here run agents' commands, so none starts with that folder as its home. `bun run test` gives them one of their own and
// names it (`test-isolated.ts`); Bun can't say which one is the user's, for it answers with HOME there too.
import { homedir } from 'node:os';

if (homedir() !== process.env.GITSPACE_TEST_HOME) {
  console.error('These tests don’t run in your own home folder. Use `bun run test <file>`, which gives them another.');
  process.exit(1);
}
