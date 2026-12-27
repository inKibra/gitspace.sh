// What a machine answers calls with, for tests that follow one from a person to the machine. Declared by hand in
// `machine-rpc.d.ts`: their sources need Bun's types, which this package's programs do not have.
export { createSignedRpcHandler } from '../../account-machine/src/signed-rpc.ts';
export { createGitSpaceRpcHandler } from '../../account-machine/src/rpc-router.ts';
