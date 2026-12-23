import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { run } from '../src/cli/run.js';
import samples from '../src/cli/samples.json' with { type: 'json' };
import type { Node } from '../src/cli/spec.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const leagues = {
  data: [{ id: '01a1b986-8c40-7d11-9a3e-5b1f2c7d8e01', alias: 'nfl', name: 'National Football League', sport: 'football', level: 'pro', period_kind: 'quarter', regulation_periods: 4 }],
};

const draftSpec = `
openapi: 3.1.0
info: {title: Draft, version: 9.9.9}
paths:
  /v1/{league}/gadgets:
    get:
      x-unreleased: true
      operationId: listGadgets
      summary: List gadgets
      parameters:
        - {name: league, in: path, required: true, schema: {type: string}}
        - {name: gadget_kind, in: query, schema: {type: string}}
        - {name: loud, in: query, schema: {type: boolean}}
      responses:
        "200":
          description: Gadgets.
          content:
            application/json:
              schema: {$ref: "#/components/schemas/GadgetList"}
              example: {data: [{id: 1}]}
    post:
      x-unreleased: true
      operationId: createGadget
      requestBody:
        content:
          application/json:
            schema: {$ref: "./shared.yaml#/components/schemas/Gadget"}
      responses:
        "201": {description: Created.}
  /v1/widgets:
    get:
      operationId: listWidgets
      parameters:
        - {name: kind, in: query, required: true, schema: {type: string}}
      responses:
        "200":
          description: Widgets.
          content:
            application/json:
              schema: {$ref: "./shared.yaml#/components/schemas/Gadget"}
components:
  schemas:
    GadgetList:
      type: object
      required: [data]
      properties:
        data: {type: array, items: {$ref: "./shared.yaml#/components/schemas/Gadget"}}
`;

const sharedSpec = `
components:
  schemas:
    Gadget:
      type: object
      required: [id]
      properties:
        id: {type: integer}
        size: {$ref: "#/components/schemas/Size"}
        secret_sauce: {type: string, x-unreleased: true}
    Size: {type: string, enum: [small, large]}
`;

let bundled: Node;
let draft: string;

beforeAll(async () => {
  bundled = parse(await readFile(new URL('../openapi.yaml', import.meta.url), 'utf8')) as Node;
  const dir = await mkdtemp(join(tmpdir(), 'statpad-cli-'));
  draft = join(dir, 'draft.yaml');
  await writeFile(draft, draftSpec);
  await writeFile(join(dir, 'shared.yaml'), sharedSpec);
});

async function cli(argv: string[], options: { responses?: Response[]; env?: Record<string, string>; columns?: number; stdin?: string } = {}) {
  const requests: Request[] = [];
  const responses = [...(options.responses ?? [])];
  let stdout = '';
  let stderr = '';
  const code = await run(argv, {
    env: { STATPAD_API_KEY: 'sk_test', ...options.env },
    bundled: async () => structuredClone(bundled),
    stdin: async () => options.stdin ?? '',
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    columns: options.columns,
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      const next = responses.shift();
      if (!next) throw new Error('unexpected request');
      return next;
    },
  });
  return { code, stdout, stderr, requests };
}

describe('calling an endpoint', () => {
  it('maps the words to the path and the flags to its parameters', async () => {
    const { code, requests, stderr } = await cli(['nfl', 'games', '--date', '2026-12-25', '--team-id=abc', '--if-none-match', '"v1"'], {
      responses: [new Response(null, { status: 304 })],
    });

    expect(requests[0]!.method).toBe('GET');
    expect(requests[0]!.url).toBe('https://api.statpad.dev/v1/nfl/games?date=2026-12-25&team_id=abc');
    expect(requests[0]!.headers.get('Authorization')).toBe('Bearer sk_test');
    expect(requests[0]!.headers.get('If-None-Match')).toBe('"v1"');
    expect(requests[0]!.headers.get('User-Agent')).toMatch(/^statpad-node\/\S+ \(cli\)$/);
    expect(code).toBe(0);
    expect(stderr).toBe('statpad: 304 Not Modified, so there is no body\n');
  });

  it('prints the response byte for byte when stdout is not a terminal', async () => {
    const body = JSON.stringify(leagues, null, 1);
    const { code, stdout, stderr } = await cli(['leagues'], { responses: [json(200, body)] });

    expect(stdout).toBe(body);
    expect(stderr).toBe('');
    expect(code).toBe(0);
  });

  it('prints a list as a table that fits the terminal', async () => {
    const { stdout } = await cli(['leagues'], { responses: [json(200, leagues)], columns: 60 });

    expect(stdout.split('\n').slice(0, 3)).toEqual([
      '                                                  period_',
      'alias  name                      sport     level  kind',
      'nfl    National Football League  football  pro    quarter',
    ]);
    expect(stdout).toContain('Not shown: ');
    expect(Math.max(...stdout.split('\n').slice(0, 3).map((line) => line.length))).toBeLessThanOrEqual(60);
  });

  const table = async (words: string[], data: unknown[], columns: number) =>
    (await cli(words, { responses: [json(200, { data, next_cursor: null })], columns })).stdout.split('\n');

  const game = (n: number, status: string, score: number | null) => ({
    away_score: score, away_team_alias: 'JAX', away_team_id: `team-${n}`, away_team_market: `Jacksonville ${n}`, away_team_name: `Jaguars ${n}`, coverage: 'full',
    home_score: score, home_team_alias: `BA${n}`, home_team_market: `Baltimore ${n}`, home_team_name: `Ravens ${n}`, id: `01a1b987-644f-7459-b8e0-810b314f71d${n}`,
    scheduled_at: `2026-11-06T01:15:0${n}Z`, status, updated_at: `2026-11-08T05:00:0${n}Z`, version: n,
  });

  it('shows who plays, when and the score in a game list', async () => {
    const games = [game(1, 'complete', 10), game(2, 'scheduled', null)];

    expect(await table(['nfl', 'games'], games, 100)).toEqual([
      '                                                                       home_  home_',
      '                                                 scheduled_            team_  team_     home_  away_',
      'id                                    status     at                    alias  name      score  score',
      '01a1b987-644f-7459-b8e0-810b314f71d1  complete   2026-11-06T01:15:01Z  BA1    Ravens 1  10     10',
      '01a1b987-644f-7459-b8e0-810b314f71d2  scheduled  2026-11-06T01:15:02Z  BA2    Ravens 2',
      '',
      'Same in every row: coverage full, away_team_alias JAX',
      'Not shown: away_team_id, home_team_market, away_team_market, away_team_name, version, updated_at. Pass --json for everything.',
      '',
    ]);
    const narrow = await table(['nfl', 'games'], [games[0], { ...games[1], away_team_alias: 'NE' }], 64);
    expect(narrow[3]).toBe('complete   2026-11-06T01:15:01Z  BA1    JAX    10     10');
  });

  it('cuts a long description to fit instead of leaving it out', async () => {
    const play = (n: number) => ({ clock_seconds: 900 - n, description: `${n} ${'long '.repeat(20)}`, id: `01a1b987-644f-7459-b8e0-810b314f71d${n}`, sequence: n, type: `type ${n}` });
    const lines = await table(['nfl', 'games', 'x', 'plays'], [play(1), play(2)], 60);

    expect(lines[2]).toMatch(/^1 {9}899 {5} type 1 {2}1 long long .*…$/);
    expect(lines[2]).toHaveLength(60);
  });

  it('leaves out bookkeeping when the id already did not fit', async () => {
    const teams = [1, 2].map((n) => ({ id: `01a1b987-644f-7459-b8e0-810b314f71d${n}`, market: `Jacksonville ${n}`, name: `Jaguars ${n}`, version: n }));
    const lines = await table(['nfl', 'teams'], teams, 50);
    expect(lines[0]).toBe('market          name');
    expect(lines).toContain('Not shown: id, version. Pass --json for everything.');
  });

  it('prints the table when the spec is too broken to order it', async () => {
    const broken = draftSpec.replace('items: {$ref: "./shared.yaml#/components/schemas/Gadget"}', 'items: {$ref: "#/components/schemas/Missing"}').replaceAll('./shared.yaml#/components/schemas/Gadget', '#/components/schemas/GadgetList');
    const { code, stdout, stderr } = await cli(['get', 'v1/nfl/gadgets', '--spec', 'https://specs.test/x'], { responses: [new Response(broken), json(200, { data: [{ size: 'big' }] })], columns: 80 });
    expect({ code, stdout }).toEqual({ code: 0, stdout: 'size\nbig\n' });
    expect(stderr).toContain('the spec is broken');
  });

  it('calls a value the same only when all of it is', async () => {
    const note = 'x'.repeat(60);
    const lines = await table(['nfl', 'games'], [{ note: `${note} ONE` }, { note: `${note} TWO` }], 80);
    expect(lines.slice(0, 3)).toEqual(['note', `${note} ONE`, `${note} TWO`]);
    expect((await table(['nfl', 'games'], [{ a: 1 }, { a: 1 }], 80)).slice(0, 3)).toEqual(['a', '1', '1']);
  });

  it('prints an API error and exits 1', async () => {
    const problem = { type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden', detail: 'no', request_id: 'r' };
    const { code, stdout, stderr } = await cli(['nfl', 'teams'], { responses: [json(403, problem)] });

    expect(JSON.parse(stdout)).toEqual(problem);
    expect(stderr).toContain('failed with 403 forbidden');
    expect(code).toBe(1);
  });

  it('takes the key from --key first, and never prints it', async () => {
    const { requests } = await cli(['leagues', '--key', 'sk_flag'], { responses: [json(200, leagues)] });
    expect(requests[0]!.headers.get('Authorization')).toBe('Bearer sk_flag');

    const bad = await cli(['leagues', '--key', 'sk_se\ncret']);
    expect(bad.code).toBe(1);
    expect(bad.stdout + bad.stderr).not.toContain('cret');
  });

  it('prints its own failures as problem JSON too, except in a terminal', async () => {
    const piped = await cli(['nope']);
    expect(JSON.parse(piped.stdout)).toMatchObject({ code: 'usage', detail: expect.stringContaining('has no endpoint "nope"') });
    expect((await cli(['nope'], { columns: 80 })).stdout).toBe('');
    expect(JSON.parse((await cli(['leagues', '--key', 'a\nb'])).stdout).code).toBe('request_failed');
  });

  it('refuses an unknown endpoint, flag, or missing key without a request', async () => {
    for (const [argv, env, message] of [
      [['nfl', 'boxscore'], {}, 'statpad <league> games <game_id> boxscore'],
      [['nfl', 'games', '--dat', '1'], {}, 'has no flag --dat. It has: --if-none-match, --date'],
      [['leagues'], { STATPAD_API_KEY: '' }, 'set STATPAD_API_KEY'],
    ] as const) {
      const { code, stderr, requests } = await cli([...argv], { env });
      expect(stderr).toContain(message);
      expect(code).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });

  it('sends a write only when -X names it, and never retries it', async () => {
    const argv = ['webhook-endpoints', 'abc', 'rotate-secret'];
    expect(await cli(argv)).toMatchObject({ code: 2, requests: [], stderr: expect.stringContaining('Pass -X POST') });

    const { code, requests } = await cli([...argv, '-X', 'POST'], { responses: [json(503, {}), json(200, {})] });
    expect(requests).toHaveLength(1);
    expect(code).toBe(1);
  });
});

describe('checking a response against the spec', () => {
  const wrong = { data: [{ ...leagues.data[0], alias: 7 }] };

  it('accepts the recorded responses', async () => {
    const paths = { getGame: [], listPlays: ['plays'], listPlayGroups: ['play-groups'], getBoxScore: ['boxscore'], listGameRoster: ['roster'] };
    const alias = { football: 'nfl', basketball: 'nba', hockey: 'nhl', baseball: 'mlb', soccer: 'epl' };
    for (const [sport, examples] of Object.entries(samples.examples)) {
      for (const [operation, { value }] of Object.entries(examples)) {
        const words = [alias[sport as keyof typeof alias], 'games', 'id', ...paths[operation as keyof typeof paths]];
        const { code, stdout, stderr } = await cli([...words, '--strict'], { responses: [json(200, value)] });
        expect({ code, stderr }, `${sport} ${operation}`).toEqual({ code: 0, stderr: '' });
        expect(JSON.parse(stdout)).toEqual(value);
      }
    }
  });

  it('says where the response differs, and exits 3 with --strict', async () => {
    const loose = await cli(['leagues'], { responses: [json(200, wrong)] });
    expect(loose.code).toBe(0);
    expect(loose.stderr).toContain("the response doesn't match the bundled spec:\n  /data/0/alias must be string");
    expect(JSON.parse(loose.stdout)).toEqual(wrong);

    expect((await cli(['leagues', '--strict'], { responses: [json(200, wrong)] })).code).toBe(3);
    expect((await cli(['leagues', '--strict'], { responses: [json(200, leagues)] })).code).toBe(0);
  });
});

describe('raw calls', () => {
  it('calls a path the spec does not describe, says so, and prints the response as it came', async () => {
    const { code, stdout, stderr, requests } = await cli(['get', '/v1/nfl/gadgets?gadget_kind=a', '-q', 'x=1'], { responses: [json(200, '{ "data":[] }')] });

    expect(requests[0]!.url).toBe('https://api.statpad.dev/v1/nfl/gadgets?gadget_kind=a&x=1');
    expect(stdout).toBe('{ "data":[] }');
    expect(stderr).toBe("statpad: the bundled spec doesn't describe GET /v1/nfl/gadgets, so the response wasn't checked\n");
    expect(code).toBe(0);
    expect((await cli(['get', '/v1/nfl/gadgets', '--strict'], { responses: [json(200, {})] })).code).toBe(3);
  });

  it('checks the response when --spec describes the path, with or without --preview', async () => {
    const { stderr } = await cli(['get', 'v1/nfl/gadgets', '--spec', draft], { responses: [json(200, { data: [{ id: 'one', size: 'huge' }] })] });

    expect(stderr).toContain("the response doesn't match the spec:\n  /data/0/id must be integer\n  /data/0/size must be equal to one of the allowed values: small, large");
  });

  it('posts a body unchanged, from an argument or stdin', async () => {
    const body = '{"id": 1}';
    for (const [data, stdin] of [[body, ''], ['@-', body]] as const) {
      const { requests, code } = await cli(['post', 'v1/nfl/gadgets', '-d', data], { responses: [json(201, {})], stdin });
      expect(requests[0]!.method).toBe('POST');
      expect(await requests[0]!.text()).toBe(body);
      expect(requests[0]!.headers.get('Content-Type')).toBe('application/json');
      expect(code).toBe(0);
    }
  });

  it('undoes the path Git Bash rewrites, and never sends the key to another host', async () => {
    const { requests } = await cli(['get', 'C:/Program Files/Git/v1/leagues'], { responses: [json(200, leagues)] });
    expect(requests[0]!.url).toBe('https://api.statpad.dev/v1/leagues');

    for (const path of ['https://other.test/v1/leagues', '//other.test/v1/leagues', '\\\\other.test\\v1', '/v1/../admin', 'v1/%2e%2e/admin']) {
      expect(await cli(['get', path])).toMatchObject({ code: 2, requests: [] });
    }
  });
});

describe('--spec and --preview', () => {
  it('covers endpoints the bundled spec lacks, and marks where they come from', async () => {
    const { code, stdout, stderr } = await cli(['describe', 'nfl', 'gadgets', '--spec', draft, '--preview']);
    const description = JSON.parse(stdout);

    expect(code).toBe(0);
    expect(stderr).toBe(`statpad: using the spec ${draft}, not the bundled one\n`);
    expect(description).toMatchObject({
      operation: 'listGadgets',
      command: 'statpad <league> gadgets',
      unreleased: true,
      spec: { source: draft, bundled: false, version: '9.9.9' },
      response: { status: 200, schema: { $ref: '#/$defs/GadgetList' }, example: { data: [{ id: 1 }] } },
    });
    expect(Object.keys(description.$defs).sort()).toEqual(['Gadget', 'GadgetList', 'Size']);
    expect(description.$defs.Gadget.properties.size).toEqual({ $ref: '#/$defs/Size' });
    expect(description.$defs.Gadget.properties.secret_sauce['x-unreleased']).toBe(true);
  });

  it('takes the spec from STATPAD_SPEC, and generates commands from it', async () => {
    const { requests, code } = await cli(['nfl', 'gadgets', '--gadget-kind', 'a', '--loud', '--preview'], {
      env: { STATPAD_SPEC: draft, STATPAD_BASE_URL: 'http://127.0.0.1:8080' },
      responses: [json(200, { data: [] })],
    });
    expect(requests[0]!.url).toBe('http://127.0.0.1:8080/v1/nfl/gadgets?gadget_kind=a&loud=true');
    expect(code).toBe(0);
  });

  it('hides unreleased endpoints and fields without --preview', async () => {
    const listed = await cli(['list', '--spec', draft]);
    expect(JSON.parse(listed.stdout).endpoints.map((endpoint: { operation: string }) => endpoint.operation)).toEqual(['listWidgets']);
    expect(listed.stderr).toContain('left out 2 unreleased endpoints');

    expect(await cli(['describe', 'nfl', 'gadgets', '--spec', draft])).toMatchObject({ code: 2, stderr: expect.stringContaining('is unreleased. Pass --preview to describe it') });

    const described = await cli(['describe', 'widgets', '--spec', draft]);
    expect(JSON.parse(described.stdout).hidden_unreleased).toEqual(['Gadget.secret_sauce']);
    expect(described.stdout).not.toContain('"secret_sauce"');
  });

  it('calls an unreleased endpoint without --preview, and says it is unreleased', async () => {
    const { code, stderr, requests } = await cli(['nfl', 'gadgets', '--spec', draft], { responses: [json(200, { data: [] })] });
    expect(code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(stderr).toContain('GET /v1/{league}/gadgets is unreleased, so only a key with its preview can use it');
  });

  it('hides unreleased parameters, schemas behind references, and their values in examples', async () => {
    const spec = `
openapi: 3.1.0
paths:
  /v1/widgets:
    get:
      operationId: listWidgets
      parameters:
        - {name: quiet_flag, in: query, x-unreleased: true, schema: {type: string}}
        - {name: quiet_shape, in: query, required: true, schema: {$ref: "#/components/schemas/Quiet"}}
        - {name: kind, in: query, schema: {type: string}}
      responses:
        "200":
          content:
            application/json:
              schema: {type: object, properties: {data: {type: array, items: {$ref: "#/components/schemas/Widget"}}}}
              example: {data: [{id: 1, quiet_field: 2, quiet_ref: {deep: 3}}]}
components:
  schemas:
    Widget:
      type: object
      properties:
        id: {type: integer}
        quiet_field: {type: integer, x-unreleased: true}
        quiet_ref: {oneOf: [{$ref: "#/components/schemas/Quiet"}, {type: "null"}]}
        quiet_part: {allOf: [{$ref: "#/components/schemas/Quiet"}]}
        mixed: {allOf: [{type: object}, {$ref: "#/components/schemas/Quiet"}]}
        next: {$ref: "#/components/schemas/Widget"}
    Quiet: {type: object, x-unreleased: true, properties: {deep: {type: integer}}}
`;
    const argv = ['describe', 'widgets', '--spec', 'https://specs.test/x'];
    const hidden = JSON.parse((await cli(argv, { responses: [new Response(spec)] })).stdout);
    expect(hidden.hidden_unreleased.sort()).toEqual(['Widget.quiet_field', 'Widget.quiet_part', 'Widget.quiet_ref', 'quiet_flag', 'quiet_shape']);
    expect(hidden.response.example).toEqual({ data: [{ id: 1 }] });
    expect(JSON.stringify({ ...hidden, hidden_unreleased: [] })).not.toMatch(/quiet|deep/i);

    expect(hidden.$defs.Widget.properties.mixed).toEqual({ allOf: [{ type: 'object' }] });

    const refused = await cli(['widgets', '--nope', '1', '--spec', 'https://specs.test/x'], { responses: [new Response(spec)] });
    expect(refused.stderr).toContain('It has: --kind.');
    const called = await cli(['widgets', '--spec', 'https://specs.test/x'], { responses: [new Response(spec), json(200, {})] });
    expect(called.stderr).not.toContain('quiet');

    const shown = JSON.parse((await cli([...argv, '--preview'], { responses: [new Response(spec)] })).stdout);
    expect(shown.hidden_unreleased).toEqual([]);
    expect(shown.response.example.data[0].quiet_ref).toEqual({ deep: 3 });
  });

  it('keeps stdout to the response when the spec is too broken to check it', async () => {
    const broken = draftSpec.replaceAll('./shared.yaml#/components/schemas/Gadget', '#/components/schemas/Missing');
    const argv = ['get', 'v1/widgets', '--spec', 'https://specs.test/x'];
    const { code, stdout, stderr } = await cli(argv, { responses: [new Response(broken), json(200, '{"id":1}')] });
    expect({ code, stdout }).toEqual({ code: 0, stdout: '{"id":1}' });
    expect(stderr).toContain("couldn't be checked, because the spec is broken");
    expect((await cli([...argv, '--strict'], { responses: [new Response(broken), json(200, '{"id":1}')] })).code).toBe(3);
  });

  it('explains a 404 from an unreleased endpoint', async () => {
    const { code, stderr } = await cli(['nfl', 'gadgets', '--spec', draft, '--preview'], { responses: [json(404, { code: 'not_found' })] });
    expect(stderr).toContain('a key without the preview gets the same 404');
    expect(code).toBe(1);
  });

  it('says the bundled spec has nothing unreleased', async () => {
    expect((await cli(['list', '--preview'])).stderr).toContain('the bundled spec has nothing unreleased');
  });

  it('loads a URL and what it refers to on the same host, without the key', async () => {
    const { code, requests } = await cli(['list', '--spec', 'https://specs.test/api/draft.yaml'], { responses: [new Response(draftSpec), new Response(sharedSpec)] });
    expect(code).toBe(0);
    expect(requests.map((request) => request.url)).toEqual(['https://specs.test/api/draft.yaml', 'https://specs.test/api/shared.yaml']);
    expect(requests.every((request) => !request.headers.has('Authorization'))).toBe(true);

    const elsewhere = draftSpec.replaceAll('./shared.yaml', 'https://other.test/shared.yaml');
    expect(await cli(['list', '--spec', 'https://specs.test/draft.yaml'], { responses: [new Response(elsewhere)] })).toMatchObject({ code: 2, requests: { length: 1 } });
  });

  it('names a spec it cannot use', async () => {
    expect(await cli(['list', '--spec', `${draft}.missing`])).toMatchObject({ code: 2, stderr: expect.stringContaining("can't read the spec") });
    expect(await cli(['list', '--spec', 'https://specs.test/x'], { responses: [new Response('hello: 1')] })).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't an OpenAPI 3.1 document") });
  });
});

describe('describe', () => {
  it('finds an endpoint by words, short words, operation or path', async () => {
    for (const target of [['nfl', 'games'], ['games'], ['listGames'], ['/v1/{league}/games'], ['v1/nfl/games'], ['get', 'v1/nfl/games']]) {
      expect(JSON.parse((await cli(['describe', ...target])).stdout).operation, target.join(' ')).toBe('listGames');
    }
    expect(JSON.parse((await cli(['describe', 'boxscore'])).stdout).operation).toBe('getBoxScore');
    expect(await cli(['describe', 'roster'])).toMatchObject({ code: 2, stderr: expect.stringContaining('fits several endpoints') });
  });

  it("shows a recorded example from the league's sport, or else the spec's", async () => {
    const nba = JSON.parse((await cli(['describe', 'nba', 'games', 'id', 'plays'])).stdout).response;
    expect(nba.example.data[0].basketball).not.toBeNull();
    expect(nba.example_source).toContain('https://statpad.dev/samples/nba-lakers-at-hawks/plays.json');
    expect(JSON.parse((await cli(['describe', 'listPlays'])).stdout).response.example_source).toBe('spec');
  });

  it('describes an endpoint for --help, and keeps an unreleased one hidden', async () => {
    expect(JSON.parse((await cli(['nfl', 'games', '--help'])).stdout).operation).toBe('listGames');
    expect(await cli(['nfl', 'gadgets', '--help', '--spec', draft])).toMatchObject({ code: 2 });
    expect((await cli(['--help'])).stdout).toContain('Exit codes: 0 success');
  });

  it('describes every operation in the bundled spec, with references that resolve', async () => {
    const { endpoints } = JSON.parse((await cli(['list'])).stdout) as { endpoints: Array<{ operation: string }> };
    expect(endpoints.length).toBeGreaterThan(20);
    for (const { operation } of endpoints) {
      const { stdout, code } = await cli(['describe', operation]);
      expect(code, operation).toBe(0);
      const description = JSON.parse(stdout);
      expect(description.operation).toBe(operation);
      for (const [, name] of stdout.matchAll(/"\$ref": "#\/\$defs\/(.+?)"/g)) expect(description.$defs, operation).toHaveProperty(name!);
      expect((await cli(['describe', operation, '--pretty'])).stdout).toContain(description.path);
    }
  });
});
