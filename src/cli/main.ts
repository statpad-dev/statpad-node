import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';

import { run } from './run.js';
import type { Node } from './spec.js';

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  bundled: async () => JSON.parse(await readFile(new URL('./openapi.json', import.meta.url), 'utf8')) as Node,
  stdin: () => text(process.stdin),
  stdout: (value) => process.stdout.write(value),
  stderr: (value) => process.stderr.write(value),
  columns: process.stdout.isTTY ? process.stdout.columns : undefined,
  fetch: (input, init) => globalThis.fetch(input, init),
});
