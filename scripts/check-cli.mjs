import { execFileSync } from 'node:child_process';

const statpad = (...args) => execFileSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8' });

const { endpoints } = JSON.parse(statpad('list'));
const described = JSON.parse(statpad('describe', 'nfl', 'games'));
if (endpoints.length === 0 || described.operation !== 'listGames' || !described.spec.bundled || described.response.example === null) {
  console.error('dist/cli.js does not describe the bundled spec');
  process.exit(1);
}
console.log(`dist/cli.js ${statpad('--version').trim()}: ${endpoints.length} endpoints`);
