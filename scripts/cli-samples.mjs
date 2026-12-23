// Cuts src/cli/samples.json from the recorded responses on https://statpad.dev/samples. Each list
// keeps only its fullest item, and nothing else is edited. Run it to refresh the examples, or pass a
// directory that holds those files to read them from there: node scripts/cli-samples.mjs <directory>.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const site = 'https://statpad.dev/samples';
const directory = process.argv[2];
if (directory && !existsSync(directory)) throw new Error(`${directory}: no such directory`);
const games = {
  football: 'nfl-bills-at-vikings',
  basketball: 'nba-lakers-at-hawks',
  hockey: 'nhl-panthers-at-capitals',
  baseball: 'mlb-brewers-at-rays',
  soccer: 'epl-man-utd-aston-villa',
};
const files = { getGame: 'game', listPlays: 'plays', listPlayGroups: 'play-groups', getBoxScore: 'boxscore', listGameRoster: 'roster' };

async function read(path) {
  if (directory) {
    const file = join(directory, path);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }
  const response = await fetch(`${site}/${path}`);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

const fullest = (items) => items.reduce((best, item) => (JSON.stringify(item).length > JSON.stringify(best).length ? item : best));
const cut = (body) => Object.fromEntries(Object.entries(body).map(([key, value]) => [key, Array.isArray(value) && value.length > 1 ? [fullest(value)] : value]));

const leagues = await read('leagues.json');
const samples = { leagues: Object.fromEntries(leagues.data.map(({ alias, sport }) => [alias, sport])), examples: {} };
for (const [sport, game] of Object.entries(games)) {
  samples.examples[sport] = {};
  for (const [operation, file] of Object.entries(files)) {
    const path = `${game}/${file}.json`;
    const body = await read(path);
    if (body) samples.examples[sport][operation] = { source: `${site}/${path}`, value: cut(body) };
  }
}
writeFileSync('src/cli/samples.json', `${JSON.stringify(samples, null, 1)}\n`);
