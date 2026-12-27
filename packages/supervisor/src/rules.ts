/** What each tightening of the command sandbox's rules keeps in, oldest first. How many there are is the rules' number,
 * which every program carries that GitSpace starts for a workspace.
 *
 * **A change that closes a hole adds a line.** Machines on that release then end what was started with fewer, as they end
 * what runs outside: with a minute's notice, and declared services and a project's Docker start again (`BoundaryRenewal`
 * in `account-machine`).
 *
 * **Any other change adds none:** it would cut people's work for nothing. What was started before it goes on, and is
 * named on the Machines page until somebody renews it.
 *
 * `sandbox-rules.test.ts` in `account-machine` asks for the decision whenever the rules change. */
export const TIGHTENED: readonly string[] = [
  'Programs run in a boundary.',
  'A program takes no lease on a file outside, and no more than its share of the kernel’s namespaces.',
];

/** Names the rules as they are now: the digest of what they are made of, which that test computes. */
export const RULES_BUILD = '64e6a2297a31a693';
