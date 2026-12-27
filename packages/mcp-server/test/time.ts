// Many tests here build the schema of every tool, which takes more than the default 5 s on a busy computer.
import { setDefaultTimeout } from 'bun:test';

setDefaultTimeout(30_000);
