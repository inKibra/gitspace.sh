import { mergeConfig } from 'vite';
import base from './vite.config';

export default mergeConfig(base, { resolve: { alias: [{ find: /^\.\.\/rpc-client\.js$/u, replacement: '/home/bradleat/work/gs-pi15/packages/account-web/src/E9FakeRpc.ts' }] } });
