import { UsageError } from './args.js';
import { example, isNode, isTemplate, type Json, list, lookup, type Node, type Operation, reply, type Spec } from './spec.js';

import samples from './samples.json' with { type: 'json' };

interface Samples {
  /** Each league's sport. */
  leagues: Record<string, string>;
  /** By sport, then operation. */
  examples: Record<string, Record<string, { source: string; value: Json }>>;
}

/** A recorded response from the operation in the sport of `league`. */
function recorded(operation: Operation, league: string | undefined) {
  const { leagues, examples } = samples as Samples;
  return league && operation.id ? examples[leagues[league] ?? '']?.[operation.id] : undefined;
}

export interface Description {
  operation: string | null;
  method: string;
  path: string;
  command: string;
  summary: string | null;
  description: string | null;
  unreleased: boolean;
  spec: SpecInfo;
  parameters: Array<{ name: string; in: string; flag: string | null; required: boolean; description: string | null; schema: Json; example: Json }>;
  request: { required: boolean; schema: Json; example: Json } | null;
  response: { status: number; description: string | null; schema: Json; example: Json; example_source: string | null } | null;
  other_statuses: number[];
  /** Every schema the ones above refer to as `#/$defs/<name>`. */
  $defs: Node;
  /** Dotted names of the fields left out because they are unreleased and `--preview` wasn't passed. */
  hidden_unreleased: string[];
}

export interface SpecInfo {
  source: string;
  bundled: boolean;
  version: string | null;
}

export const specInfo = (spec: Spec): SpecInfo => ({
  source: spec.source ?? 'bundled',
  bundled: spec.source === undefined,
  version: spec.version ?? null,
});

export const flagFor = (name: string) => `--${name.toLowerCase().replaceAll('_', '-')}`;

/** The words that call the operation, such as `nfl games` for `/v1/{league}/games`. */
export function command(operation: Operation): string {
  const words = operation.path.split('/').filter(Boolean).slice(1).map((segment) => (isTemplate(segment) ? segment.replace(/{(.*?)}/g, '<$1>') : segment));
  return ['statpad', ...words, ...(operation.method === 'GET' ? [] : ['-X', operation.method])].join(' ');
}

export function describe(spec: Spec, operation: Operation, preview: boolean, league?: string): Description {
  const schemas = new Schemas(spec.doc, preview);
  const text = (value: Json | undefined) => (typeof value === 'string' ? value.trim() : null);
  const statuses = isNode(operation.node.responses) ? Object.keys(operation.node.responses) : [];
  const success = statuses.find((status) => status.startsWith('2'));
  const ok = success === undefined ? undefined : reply(spec, operation, success);
  const sample = spec.source !== undefined && ok?.example !== undefined ? undefined : recorded(operation, league);
  const body = isNode(operation.node.requestBody) ? operation.node.requestBody : undefined;
  const request = body && typeof body.$ref === 'string' ? lookup(spec.doc, body.$ref) : body;
  const media = isNode(request) && isNode(request.content) ? Object.values(request.content)[0] : undefined;
  return {
    operation: operation.id ?? null,
    method: operation.method,
    path: operation.path,
    command: command(operation),
    summary: text(operation.node.summary),
    description: text(operation.node.description),
    unreleased: operation.unreleased,
    spec: specInfo(spec),
    parameters: operation.parameters.filter((parameter) => schemas.shows(parameter)).map((parameter) => ({
      name: parameter.name,
      in: parameter.in,
      flag: parameter.in === 'path' ? null : flagFor(parameter.name),
      required: parameter.required,
      description: text(parameter.description),
      schema: schemas.take(parameter.schema),
      example: parameter.example ?? null,
    })),
    request: isNode(request) && isNode(media)
      ? { required: request.required === true, schema: schemas.take(media.schema ?? {}), example: schemas.scrub(example(spec.doc, media) ?? null, media.schema ?? {}) }
      : null,
    response: ok && success
      ? {
          status: Number(success),
          description: text(ok.description),
          schema: ok.schema === undefined ? null : schemas.take(ok.schema),
          example: sample?.value ?? schemas.scrub(ok.example ?? null, ok.schema ?? {}),
          example_source: sample ? `${sample.source}, with one item kept in each list` : ok.example === undefined ? null : 'spec',
        }
      : null,
    other_statuses: statuses.filter((status) => status !== success).map(Number).filter(Number.isInteger),
    $defs: schemas.defs,
    hidden_unreleased: schemas.hidden,
  };
}

/** Whether `describe` shows the parameter. */
export const shows = (spec: Spec, parameter: Operation['parameters'][number], preview: boolean) => new Schemas(spec.doc, preview).shows(parameter);

/** Copies schemas out of the spec so that they stand alone, with what they refer to in `defs`. */
class Schemas {
  readonly defs: Node = {};
  readonly hidden: string[] = [];
  readonly #names = new Map<string, string>();

  constructor(
    readonly doc: Node,
    readonly preview: boolean,
  ) {}

  take(value: Json, within = ''): Json {
    if (Array.isArray(value)) return value.map((item) => this.take(item, within));
    if (!isNode(value)) return value;
    const out: Node = {};
    for (const [key, all] of Object.entries(value)) {
      const child = ['oneOf', 'anyOf', 'allOf'].includes(key) ? list(all).filter((option) => !this.#hides(option)) : all;
      if (key === '$ref' && typeof child === 'string') out.$ref = `#/$defs/${this.#define(child)}`;
      else if (key === 'properties' && isNode(child)) out.properties = this.#properties(child, within);
      else if (key === 'example' || key === 'examples' || key === 'enum' || key === 'const' || key === 'default') out[key] = child;
      else out[key] = this.take(child, within);
    }
    return out;
  }

  shows(parameter: Operation['parameters'][number]): boolean {
    if (this.preview || (!parameter.unreleased && !this.#hides(parameter.schema))) return true;
    this.hidden.push(parameter.name);
    return false;
  }

  /** Whether the schema is unreleased, or is only a way to reach one that is. */
  #hides(schema: Json | undefined, seen: string[] = []): boolean {
    if (this.preview || !isNode(schema)) return false;
    if (schema['x-unreleased'] === true) return true;
    if (typeof schema.$ref === 'string') return !seen.includes(schema.$ref) && this.#hides(this.#target(schema.$ref), [...seen, schema.$ref]);
    const parts = list(schema.allOf);
    if (parts.length > 0 && parts.every((part) => this.#hides(part, seen))) return true;
    if (schema.items !== undefined) return this.#hides(schema.items, seen);
    const options = [...list(schema.oneOf), ...list(schema.anyOf)].filter((option) => !isNode(option) || option.type !== 'null');
    return options.length > 0 && options.every((option) => this.#hides(option, seen));
  }

  #target(ref: string): Json {
    const target = lookup(this.doc, ref);
    if (target === undefined) throw new UsageError(`the spec's reference ${ref} leads nowhere`);
    return target;
  }

  /** Copies an example without the fields that `schema` hides. */
  scrub(value: Json, schema: Json): Json {
    if (this.preview || !isNode(schema)) return value;
    if (typeof schema.$ref === 'string') return this.scrub(value, this.#target(schema.$ref));
    let out = value;
    for (const part of [...list(schema.allOf), ...list(schema.oneOf), ...list(schema.anyOf)]) out = this.scrub(out, part);
    if (Array.isArray(out)) return out.map((item) => this.scrub(item, schema.items ?? {}));
    if (!isNode(out)) return out;
    const properties = isNode(schema.properties) ? schema.properties : {};
    return Object.fromEntries(
      Object.entries(out)
        .filter(([key]) => !this.#hides(properties[key]))
        .map(([key, child]) => [key, this.scrub(child, properties[key] ?? schema.additionalProperties ?? {})]),
    );
  }

  #properties(properties: Node, within: string): Node {
    const out: Node = {};
    for (const [name, property] of Object.entries(properties)) {
      const field = within ? `${within}.${name}` : name;
      if (this.#hides(property)) this.hidden.push(field);
      else out[name] = this.take(property, field);
    }
    return out;
  }

  #define(ref: string): string {
    const known = this.#names.get(ref);
    if (known) return known;
    const base = decodeURIComponent(ref.split('/').at(-1)!);
    let name = base;
    for (let n = 2; Object.hasOwn(this.defs, name); n++) name = `${base}${n}`;
    this.#names.set(ref, name);
    this.defs[name] = {};
    this.defs[name] = this.take(this.#target(ref), name);
    return name;
  }
}

/** The description as text for a terminal, with the schemas written like TypeScript types. */
export function render(it: Description): string {
  const lines = [`${it.method} ${it.path}${it.unreleased ? '  (unreleased)' : ''}`, `  ${it.command}`];
  if (it.summary) lines.push('', it.summary);
  if (it.description) lines.push('', it.description);
  if (it.parameters.length > 0) {
    lines.push('', 'Parameters');
    for (const parameter of it.parameters) {
      const label = parameter.flag ?? `<${parameter.name}>`;
      lines.push(`  ${label}  ${type(parameter.schema, 1)}${parameter.required ? '' : '  optional'}`);
      if (parameter.description) lines.push(...parameter.description.split('\n').map((line) => `      ${line}`.trimEnd()));
    }
  }
  if (it.request) {
    lines.push('', `Request body: ${type(it.request.schema, 0)}`);
    if (it.request.example !== null) lines.push('', 'Request example', JSON.stringify(it.request.example, null, 2));
  }
  if (it.response) {
    lines.push('', `Response ${it.response.status}: ${it.response.schema === null ? 'no body' : type(it.response.schema, 0)}`);
  }
  for (const [name, schema] of Object.entries(it.$defs)) lines.push('', `${name} = ${type(schema, 0)}`);
  if (it.other_statuses.length > 0) lines.push('', `Other statuses: ${it.other_statuses.join(', ')}`);
  if (it.response && it.response.schema !== null) {
    lines.push('', ...(it.response.example === null ? ['The spec has no example response.'] : [`Example response (${it.response.example_source})`, JSON.stringify(it.response.example, null, 2)]));
  }
  return lines.join('\n');
}

function type(schema: Json, depth: number): string {
  if (!isNode(schema)) return schema === false ? 'never' : 'unknown';
  if (typeof schema.$ref === 'string') return schema.$ref.split('/').at(-1)!;
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  const union = [...list(schema.oneOf), ...list(schema.anyOf)];
  if (union.length > 0) return union.map((option) => type(option, depth)).join(' | ');
  if (Array.isArray(schema.allOf)) return schema.allOf.map((part) => type(part, depth)).join(' & ');
  const types = Array.isArray(schema.type) ? schema.type : [schema.type ?? (schema.properties ? 'object' : 'unknown')];
  return types.map((kind) => {
    if (kind === 'array') {
      const item = type(schema.items ?? {}, depth);
      return /[|&]/.test(item) && !item.startsWith('{') ? `(${item})[]` : `${item}[]`;
    }
    if (kind === 'object') return object(schema, depth);
    return typeof schema.format === 'string' && kind !== 'null' ? `${String(kind)}(${schema.format})` : String(kind);
  }).join(' | ');
}

function object(schema: Node, depth: number): string {
  if (!isNode(schema.properties)) return `{ [key]: ${type(schema.additionalProperties ?? {}, depth)} }`;
  const required = list(schema.required);
  const pad = '  '.repeat(depth + 1);
  const fields = Object.entries(schema.properties).map(([name, property]) => {
    const node = isNode(property) ? property : {};
    const notes = [node['x-unreleased'] === true ? 'unreleased' : '', typeof node.description === 'string' ? node.description.trim().replace(/\s+/g, ' ') : ''].filter(Boolean);
    return `${pad}${name}${required.includes(name) ? '' : '?'}: ${type(property, depth + 1)}${notes.length > 0 ? `  // ${notes.join(': ')}` : ''}`;
  });
  return `{\n${fields.join('\n')}\n${'  '.repeat(depth)}}`;
}
