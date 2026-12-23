import { readFileSync, writeFileSync } from 'node:fs';

import { build } from 'rolldown';
import { parse } from 'yaml';

const { output } = await build({
  input: 'src/cli/main.ts',
  platform: 'node',
  output: { file: 'dist/cli.js', format: 'esm', banner: '#!/usr/bin/env node', minify: { compress: true, mangle: false } },
});
writeFileSync('dist/openapi.json', JSON.stringify(parse(readFileSync('openapi.yaml', 'utf8'))));

const packages = new Set(
  output[0].moduleIds.flatMap((id) => id.replaceAll('\\', '/').match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules)/)?.[1] ?? []),
);
const licenses = [...packages].sort().map((name) => {
  const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'));
  return `${name} ${version}\n\n${readFileSync(`node_modules/${name}/LICENSE`, 'utf8').trim()}\n`;
});
writeFileSync('dist/cli-licenses.txt', `dist/cli.js includes these packages.\n\n${licenses.join('\n---\n\n')}`);
