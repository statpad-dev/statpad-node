import { readFile } from 'node:fs/promises';

import { DEFAULT_BASE_URL, Statpad } from '../index.js';
import { USER_AGENT, VERSION } from '../version.js';
import { type Args, parseArgs, UsageError } from './args.js';
import { command, describe, flagFor, render, shows, specInfo } from './describe.js';
import samples from './samples.json' with { type: 'json' };
import {
  deref,
  isNode,
  isTemplate,
  type Json,
  loadSpec,
  localPath,
  matchPath,
  mismatches,
  type Node,
  type Operation,
  parseSpec,
  pathValues,
  reply,
  type Spec,
} from './spec.js';

export interface Io {
  env: Record<string, string | undefined>;
  /** Reads the spec in this package. */
  bundled: () => Promise<Node>;
  stdin: () => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The terminal's width, or undefined when stdout isn't a terminal. */
  columns: number | undefined;
  fetch: typeof fetch;
}

const RAW = ['get', 'post', 'put', 'patch', 'delete'];

const HELP = `Usage
  statpad <path words> [--parameter value]   Call an endpoint: statpad nfl games --date 2026-12-25
  statpad describe <endpoint>                Show its parameters, response schema and an example, without calling it
  statpad list                               List the endpoints
  statpad get|post|put|patch|delete <path>   Call any path, in the spec or not: statpad get v1/nfl/games

Name an endpoint to describe by its words (nfl games), its operation (listGames) or its path.

Options
  --spec <file|url>    Use another OpenAPI document instead of the bundled one (or set STATPAD_SPEC)
  --preview            List and describe what the spec marks x-unreleased
  --key <key>          Use this key instead of STATPAD_API_KEY. Other users of the machine may see it
  --base-url <url>     Call another server (or set STATPAD_BASE_URL)
  --timeout <seconds>  Give up after this long, retries included (30 by default)
  -X, --method <name>  The method, for a path that has several
  -d, --data <json>    A request body: JSON, @file, or @- for stdin
  -q name=value        Add a query parameter, whether or not the spec has it
  -i, --include        Print the status and headers to stderr
  --strict             Exit 3 when a response doesn't match the spec
  --json, --pretty     Choose JSON or readable output (JSON unless stdout is a terminal)
  --version, --help

"statpad <path words> --help" describes that endpoint. The key comes from STATPAD_API_KEY.
The response goes to stdout and notes go to stderr. A failure prints problem JSON (RFC 9457).
Exit codes: 0 success, 1 the request failed, 2 wrong usage, 3 a --strict mismatch.`;

export async function run(argv: string[], io: Io): Promise<number> {
  let args: Args | undefined;
  const note = (message: string) => {
    const key = args?.key ?? io.env.STATPAD_API_KEY;
    io.stderr(`statpad: ${key ? message.replaceAll(key, '[key]') : message}\n`);
  };
  const fail = (code: string, title: string, detail: string) => {
    const key = args?.key ?? io.env.STATPAD_API_KEY;
    if (args?.json || (!args?.pretty && io.columns === undefined)) {
      io.stdout(`${JSON.stringify({ type: 'about:blank', title, code, detail: key ? detail.replaceAll(key, '[key]') : detail })}\n`);
    }
    note(detail);
  };
  try {
    args = parseArgs(argv);
    if (args.version) {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    const [first, ...rest] = args.words;
    if (first === undefined && !args.help) throw new UsageError('name an endpoint, or run "statpad --help"');
    if (first === undefined || first === 'help' || (args.help && [...RAW, 'list', 'describe'].includes(first))) {
      io.stdout(`${HELP}\n`);
      return 0;
    }
    if (args.json && args.pretty) throw new UsageError('pass --json or --pretty, not both');
    const pretty = args.pretty || (!args.json && io.columns !== undefined);
    const source = args.spec ?? (io.env.STATPAD_SPEC || undefined);
    const spec = source === undefined ? parseSpec(await io.bundled()) : await loadSpec(source, io.fetch);
    if (source !== undefined) note(`using the spec ${source}, not the bundled one`);
    if (args.preview && !JSON.stringify(spec.doc).includes('"x-unreleased":true')) {
      note(
        source === undefined
          ? 'the bundled spec has nothing unreleased, because that is removed before it is published. Pass --spec with a document that has it'
          : `${source} marks nothing x-unreleased`,
      );
    }
    if (first === 'list' || first === 'describe' || args.help) {
      const stray = args.params[0];
      if (stray) throw new UsageError(`${first} has no flag --${stray.name}`);
      if (first === 'list') return printList(spec, args, pretty, io);
      const words = first === 'describe' ? rest : args.words;
      const operation = find(spec, words, args);
      const league = words.flatMap((word) => word.split('/')).find((word) => Object.hasOwn(samples.leagues, word));
      const description = describe(spec, operation, args.preview, league);
      if (description.hidden_unreleased.length > 0) note(`left out ${count(description.hidden_unreleased.length, 'unreleased field')}. Pass --preview to include them`);
      io.stdout(`${pretty ? render(description) : JSON.stringify(description, null, 2)}\n`);
      return 0;
    }
    return await call(spec, args, RAW.includes(first.toLowerCase()), pretty, io, note);
  } catch (error) {
    if (error instanceof UsageError) {
      fail('usage', 'Wrong usage', error.message);
      return 2;
    }
    const cause = (error as Error).cause;
    const [code, title] = error instanceof NoResponse ? ['request_failed', 'No response'] : ['internal', 'The command failed'];
    fail(code!, title!, `${(error as Error).message}${cause instanceof Error ? `: ${cause.message || (cause as NodeJS.ErrnoException).code}` : ''}`);
    return 1;
  }
}

/** The request got no response: its message and cause are the ones `fetch` gave. */
class NoResponse extends Error {}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function printList(spec: Spec, args: Args, pretty: boolean, io: Io): number {
  const shown = spec.operations.filter((operation) => args.preview || !operation.unreleased);
  const hidden = spec.operations.length - shown.length;
  if (hidden > 0) io.stderr(`statpad: left out ${count(hidden, 'unreleased endpoint')}. Pass --preview to include them\n`);
  const rows = shown.map((operation) => ({
    command: command(operation),
    operation: operation.id ?? null,
    method: operation.method,
    path: operation.path,
    summary: typeof operation.node.summary === 'string' ? operation.node.summary : null,
    unreleased: operation.unreleased,
  }));
  if (!pretty) {
    io.stdout(`${JSON.stringify({ spec: specInfo(spec), endpoints: rows }, null, 2)}\n`);
    return 0;
  }
  const width = Math.max(...rows.map((row) => row.command.length), 0);
  for (const row of rows) io.stdout(`${row.command.padEnd(width)}  ${row.summary ?? ''}${row.unreleased ? ' (unreleased)' : ''}\n`);
  return 0;
}

const pathOf = (words: string[]) => `/v1/${words.join('/')}`;
const literals = (path: string) => path.split('/').filter((segment, i) => i > 1 && segment && !isTemplate(segment)).join(' ');

function find(spec: Spec, words: string[], args: Args): Operation {
  if (words.length === 0) throw new UsageError('describe needs an endpoint, such as: statpad describe nfl games');
  const [verb = '', ...others] = words;
  const method = args.method ?? (others.length > 0 && RAW.includes(verb.toLowerCase()) ? verb : undefined);
  const target = method !== undefined && args.method === undefined ? others : words;
  const joined = target.join(' ');
  const path = target.length === 1 && joined.includes('/') ? normalizePath(joined) : undefined;
  const candidates = [
    spec.operations.filter((operation) => operation.id?.toLowerCase() === joined.toLowerCase()),
    spec.operations.filter((operation) => operation.path === path),
    matchPath(spec.operations, path?.split('?')[0] ?? pathOf(target)),
    spec.operations.filter((operation) => literals(operation.path) === joined),
    spec.operations.filter((operation) => literals(operation.path).endsWith(` ${joined}`)),
  ].find((matches) => matches.length > 0);
  if (!candidates) throw unknown(spec, joined, args.preview);
  const depth = (operation: Operation) => operation.path.split('/').length;
  const shallowest = Math.min(...candidates.map(depth));
  const nearest = candidates.filter((operation) => depth(operation) === shallowest);
  if (new Set(nearest.map((operation) => operation.path)).size > 1) {
    const visible = nearest.filter((operation) => args.preview || !operation.unreleased);
    throw new UsageError(`"${joined}" fits several endpoints. Pick one:${visible.map((operation) => `\n  ${command(operation)}`).join('')}`);
  }
  return choose(nearest, method, args.preview);
}

function choose(candidates: Operation[], method: string | undefined, preview: boolean): Operation {
  const wanted = method?.toUpperCase();
  const visible = candidates.filter((operation) => preview || !operation.unreleased);
  if (visible.length === 0) {
    throw new UsageError(`${candidates[0]!.method} ${candidates[0]!.path} is unreleased. Pass --preview to describe it`);
  }
  const chosen = wanted ? visible.find((operation) => operation.method === wanted) : visible.find((operation) => operation.method === 'GET') ?? (visible.length === 1 ? visible[0] : undefined);
  if (!chosen) {
    const methods = visible.map((operation) => operation.method).join(', ');
    throw new UsageError(`${visible[0]!.path} has ${methods}. Pick one with -X`);
  }
  return chosen;
}

function unknown(spec: Spec, asked: string, preview: boolean): UsageError {
  const words = asked.split(/[\s/]+/);
  const near = spec.operations
    .filter((operation) => (preview || !operation.unreleased) && literals(operation.path).split(' ').some((literal) => words.includes(literal)))
    .slice(0, 5)
    .map((operation) => `\n  ${command(operation)}`);
  return new UsageError(
    `the ${spec.source === undefined ? 'bundled spec' : 'spec'} has no endpoint "${asked}".${near.length > 0 ? ` Close ones:${near.join('')}` : ''}\nRun "statpad list" for all of them, or "statpad get <path>" to call a path the spec doesn't have.`,
  );
}

const hasDots = (segments: string[]) => segments.some((segment) => /^(\.|%2e){1,2}$/i.test(segment));

/**
 * The path to call, from what the shell passed. Git Bash on Windows rewrites an argument such as
 * `/v1/leagues` to `C:/Program Files/Git/v1/leagues`, so that is undone.
 */
function normalizePath(given: string): string {
  const path = given.replace(/^[A-Za-z]:[\\/].*?[\\/](?=v\d+(?:[\\/]|$))/, '/');
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith('//') || path.includes('\\')) {
    throw new UsageError(`"${given}" isn't a path on the API. Pass one such as v1/leagues, and use --base-url to call another server`);
  }
  if (hasDots(path.split('?')[0]!.split('/'))) throw new UsageError(`"${given}" has a . or .. in its path`);
  return path.startsWith('/') ? path : `/${path}`;
}

async function call(spec: Spec, args: Args, raw: boolean, pretty: boolean, io: Io, note: (message: string) => void): Promise<number> {
  const body = args.data === undefined ? undefined : await readData(args.data, io);
  let method: string;
  let path: string;
  let operation: Operation | undefined;
  if (raw) {
    const [verb = '', given, ...extra] = args.words;
    if (given === undefined || extra.length > 0) throw new UsageError(`${verb} needs one path, such as: statpad ${verb} v1/leagues`);
    if (args.method) throw new UsageError(`${verb} already names the method, so -X doesn't apply`);
    const stray = args.params[0];
    if (stray) throw new UsageError(`${verb} has no flag --${stray.name}. Pass a query parameter as -q ${stray.name}=value`);
    method = verb.toUpperCase();
    path = normalizePath(given);
    operation = matchPath(spec.operations, path.split('?')[0]!).find((candidate) => candidate.method === method);
  } else {
    if (hasDots(args.words)) throw new UsageError('. and .. are not part of an endpoint');
    path = pathOf(args.words.map(encodeURIComponent));
    const candidates = matchPath(spec.operations, path);
    if (candidates.length === 0) throw unknown(spec, args.words.join(' '), args.preview);
    operation = choose(candidates, args.method, true);
    method = operation.method;
    if (method !== 'GET' && !args.method) throw new UsageError(`${operation.path} is a ${method}. Pass -X ${method} to send it`);
  }

  const query: Record<string, string | string[]> = {};
  if (raw && path.includes('?') && args.query.length > 0) {
    path += `&${new URLSearchParams(args.query)}`;
    args.query = [];
  }
  const headers: Record<string, string> = {};
  const add = (name: string, value: string) => {
    const before = query[name];
    query[name] = before === undefined ? value : [before, value].flat();
  };
  for (const [name, value] of args.query) add(name, value);
  if (operation && !raw) bindParameters(spec, operation, path, args, add, headers);
  if (operation && !raw) {
    const missing = operation.parameters.find((parameter) => parameter.required && parameter.in === 'query' && query[parameter.name] === undefined && shows(spec, parameter, args.preview));
    if (missing) throw new UsageError(`${command(operation)} needs ${flagFor(missing.name)}`);
  }

  if (operation?.unreleased) note(`${method} ${operation.path} is unreleased, so only a key with its preview can use it`);
  const apiKey = args.key ?? io.env.STATPAD_API_KEY;
  if (!apiKey) throw new UsageError('set STATPAD_API_KEY to a key from https://app.statpad.dev, or pass --key');
  const seconds = Number(args.timeout ?? 30);
  if (!(seconds > 0 && seconds <= 86_400)) throw new UsageError('--timeout needs a number of seconds');
  const { response, text } = await send({ seconds, apiKey, baseUrl: args.baseUrl ?? (io.env.STATPAD_BASE_URL || DEFAULT_BASE_URL), method, path, query, headers, body, fetch: io.fetch });

  if (args.include) {
    io.stderr(`HTTP ${response.status}\n${[...response.headers].map(([name, value]) => `${name}: ${value}\n`).join('')}\n`);
  }
  let parsed: Json | undefined;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    parsed = undefined;
  }
  io.stdout(pretty && parsed !== undefined ? `${readable(parsed, io.columns ?? 100, fieldOrder(spec, operation, response.status))}\n` : text);
  if (pretty && parsed === undefined && text && !text.endsWith('\n')) io.stdout('\n');

  const matched = check(spec, operation, method, path, response, text, parsed, note);
  if (response.status === 304) note('304 Not Modified, so there is no body');
  if (!response.ok && response.status !== 304) {
    const problem = isNode(parsed) ? parsed : {};
    note(`${method} ${path.split('?')[0]} failed with ${response.status}${typeof problem.code === 'string' ? ` ${problem.code}` : ''}`);
    if (response.status === 404 && operation?.unreleased) note('a key without the preview gets the same 404 as for an unknown path');
    return 1;
  }
  return args.strict && !matched ? 3 : 0;
}

function bindParameters(spec: Spec, operation: Operation, path: string, args: Args, add: (name: string, value: string) => void, headers: Record<string, string>): void {
  const flags = operation.parameters.filter((parameter) => parameter.in === 'query' || parameter.in === 'header');
  for (const { name, value } of args.params) {
    const parameter = flags.find((candidate) => flagFor(candidate.name) === flagFor(name));
    if (!parameter) {
      if (Object.keys(pathValues(operation, path)).some((key) => flagFor(key) === flagFor(name))) {
        throw new UsageError(`${name} is part of the path: ${command(operation)}`);
      }
      throw new UsageError(`${command(operation)} has no flag --${name}. It has: ${flags.filter((candidate) => shows(spec, candidate, args.preview)).map((candidate) => flagFor(candidate.name)).join(', ') || 'none'}. To send it anyway, pass -q ${name}=value`);
    }
    const boolean = isNode(parameter.schema) && parameter.schema.type === 'boolean';
    if (value === undefined && !boolean) throw new UsageError(`--${name} needs a value`);
    if (parameter.in === 'header') headers[parameter.name] = value!;
    else add(parameter.name, value ?? 'true');
  }
}

async function readData(data: string, io: Io): Promise<string> {
  let body = data;
  if (data === '@-') {
    body = await io.stdin();
  } else if (data.startsWith('@')) {
    try {
      body = await readFile(localPath(data.slice(1)), 'utf8');
    } catch (error) {
      throw new UsageError(`can't read --data: ${(error as Error).message}`);
    }
  }
  try {
    JSON.parse(body);
  } catch {
    throw new UsageError("--data isn't valid JSON");
  }
  return body;
}

interface Request {
  seconds: number;
  apiKey: string;
  baseUrl: string;
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  body: string | undefined;
  fetch: typeof fetch;
}

/** Sends through the SDK's client and returns the last response with its body untouched. */
async function send({ seconds, apiKey, baseUrl, method, path, query, headers, body, fetch: fetchImpl }: Request): Promise<{ response: Response; text: string }> {
  let last: { response: Response; text: string } | undefined;
  const statpad = new Statpad({
    apiKey,
    baseUrl,
    fetch: async (input, init) => {
      last = undefined;
      const response = await fetchImpl(input, init);
      last = { response, text: await response.clone().text() };
      return response;
    },
  });
  try {
    await statpad.client.request({
      method: method as 'GET',
      url: path,
      query: Object.keys(query).length > 0 ? query : undefined,
      headers: { 'User-Agent': `${USER_AGENT} (cli)`, ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body, bodySerializer: null }),
      signal: AbortSignal.timeout(seconds * 1000),
      security: [{ scheme: 'bearer', type: 'http' }],
    });
  } catch (error) {
    if (!last) throw new NoResponse((error as Error).message, { cause: (error as Error).cause });
  }
  return last!;
}

/** Says how the response compares with the spec, and returns whether it was checked and matched. */
function check(...args: Parameters<typeof compare>): boolean {
  try {
    return compare(...args);
  } catch (error) {
    args[7](`the response couldn't be checked, because the spec is broken: ${(error as Error).message}`);
    return false;
  }
}

function compare(spec: Spec, operation: Operation | undefined, method: string, path: string, response: Response, text: string, parsed: Json | undefined, note: (message: string) => void): boolean {
  const label = spec.source === undefined ? 'the bundled spec' : 'the spec';
  if (!operation) {
    note(`${label} doesn't describe ${method} ${path.split('?')[0]}, so the response wasn't checked`);
    return false;
  }
  const expected = reply(spec, operation, String(response.status));
  if (!expected) {
    note(`${label} doesn't list a ${response.status} for ${method} ${operation.path}, so the response wasn't checked`);
    return false;
  }
  if (expected.schema === undefined) {
    if (text === '') return true;
    note(`${label} gives no JSON schema for this ${response.status}, so the response wasn't checked`);
    return false;
  }
  if (parsed === undefined) {
    note(`the response isn't JSON, and ${label} says it should be`);
    return false;
  }
  const problems = mismatches(spec, expected.pointer, parsed);
  if (problems.length === 0) return true;
  const more = problems.length > 10 ? `\n  and ${problems.length - 10} more` : '';
  note(`the response doesn't match ${label}:\n  ${problems.slice(0, 10).join('\n  ')}${more}`);
  return false;
}

/** The names of a listed item's fields, in the order the spec gives them, or none when it is too broken to say. */
function fieldOrder(spec: Spec, operation: Operation | undefined, status: number): string[] {
  try {
    const schema = operation && deref(spec.doc, reply(spec, operation, String(status))?.schema);
    const data = isNode(schema) && isNode(schema.properties) ? deref(spec.doc, schema.properties.data) : undefined;
    const item = isNode(data) ? deref(spec.doc, data.items) : undefined;
    return isNode(item) && isNode(item.properties) ? Object.keys(item.properties) : [];
  } catch {
    return [];
  }
}

const ID = 'id';
/** A column with a value longer than this holds prose, which can be cut to fit. */
const PROSE = 40;
const isBookkeeping = (key: string) => key.endsWith('_id') || ['version', 'created_at', 'updated_at'].includes(key);

/**
 * A list response as a table that fits the terminal, with the columns the spec names first. Headers
 * break at underscores to stay narrow. Anything else is indented JSON.
 */
function readable(body: Json, columns: number, order: string[]): string {
  const rows = isNode(body) && Array.isArray(body.data) ? body.data : undefined;
  if (!rows || rows.length === 0 || !rows.every(isNode)) return JSON.stringify(body, null, 2);
  const cell = (value: Json | undefined) => (value === null || value === undefined ? '' : String(value).replace(/\s+/g, ' '));
  const found = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((key) => rows.every((row) => typeof row[key] !== 'object' || row[key] === null) && rows.some((row) => cell(row[key]) !== ''));
  const keys = [...order.filter((key) => found.includes(key)), ...found.filter((key) => !order.includes(key))];
  const all = keys.map((key) => {
    const cells = rows.map((row) => cell(row[key]));
    const header = key.split(/(?<=_)/);
    return { key, header, cells, width: Math.max(...[...header, ...cells].map((value) => value.length)) };
  });
  const varying = all.filter(({ key, cells }) => key === ID || rows.length === 1 || new Set(cells).size > 1);
  const useful = varying.length > 0 ? varying : all;

  // An id is long, so it takes its place first only when that leaves room for the rest.
  const hasProse = useful.some(({ key, width }) => key !== ID && !isBookkeeping(key) && width > PROSE);
  const rank = (key: string) => {
    if (key === ID) return hasProse || columns < 96 ? 1 : -1;
    if (isBookkeeping(key)) return 3;
    return keys.includes(key.replace(/_(market|name)$/, '_alias')) && /_(market|name)$/.test(key) ? 2 : 0;
  };
  const widths = new Map<string, number>();
  let room = columns;
  for (const { key, width } of [...useful].sort((a, b) => rank(a.key) - rank(b.key))) {
    const fits = width <= room ? width : width > PROSE && room >= 20 ? room : undefined;
    if (fits === undefined && widths.size > 0) {
      if (key === ID) break;
      continue;
    }
    widths.set(key, fits ?? width);
    room -= (fits ?? width) + 2;
  }
  const table = useful.filter(({ key }) => widths.has(key));
  const height = Math.max(...table.map(({ header }) => header.length));
  const line = (value: (column: (typeof table)[number]) => string) =>
    table.map((column) => {
      const text = value(column);
      const width = widths.get(column.key)!;
      return (text.length > width ? `${text.slice(0, width - 1)}…` : text).padEnd(width);
    }).join('  ').trimEnd();
  const headers = Array.from({ length: height }, (_, i) => line(({ header }) => header[i - height + header.length] ?? ''));

  const same = all.filter((column) => !useful.includes(column) && !isBookkeeping(column.key));
  const left = all.filter(({ key }) => !widths.has(key) && !same.some((column) => column.key === key));
  const notes = [
    same.length > 0 ? `Same in every row: ${same.map(({ key, cells }) => `${key} ${cells[0]!.length > PROSE ? `${cells[0]!.slice(0, PROSE)}…` : cells[0]}`).join(', ')}` : '',
    left.length > 0 ? `Not shown: ${left.map(({ key }) => key).join(', ')}. Pass --json for everything.` : '',
    isNode(body) && typeof body.next_cursor === 'string' ? `Next page: --cursor ${body.next_cursor}` : '',
  ].filter(Boolean);
  return [...headers, ...rows.map((_, i) => line(({ cells }) => cells[i]!)), ...(notes.length > 0 ? ['', ...notes] : [])].join('\n');
}
