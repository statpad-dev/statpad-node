import { readFileSync } from 'node:fs';

const allowed = /^(dist\/.+|README\.md|LICENSE|package\.json)$/;

const output = JSON.parse(readFileSync(0, 'utf8'));
const [pack] = Array.isArray(output) ? output : Object.values(output);
const files = pack.files.map((file) => file.path).sort();
const unexpected = files.filter((path) => !allowed.test(path));

console.log(`${pack.filename}: ${files.length} files, ${pack.size} bytes packed`);
for (const path of files) console.log(`  ${path}`);
const missing = ['dist/index.js', 'dist/index.d.ts', 'dist/cli.js', 'dist/openapi.json'].filter((path) => !files.includes(path));
if (unexpected.length > 0 || missing.length > 0) {
  console.error(`unexpected tarball contents: ${unexpected.join(', ') || `missing ${missing.join(', ')}`}`);
  process.exit(1);
}
