import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import { parse } from 'yaml';

import { UsageError } from './args.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Node = { [key: string]: Json };

export interface Parameter {
  name: string;
  in: string;
  required: boolean;
  unreleased: boolean;
  description: string | undefined;
  schema: Json;
  example: Json | undefined;
}

export interface Operation {
  id: string | undefined;
  method: string;
  path: string;
  unreleased: boolean;
  node: Node;
  parameters: Parameter[];
}

export interface Spec {
  /** The file or URL it was loaded from, or undefined for the spec in this package. */
  source: string | undefined;
  version: string | undefined;
  doc: Node;
  operations: Operation[];
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const EXTERNAL = 'x-external';

export const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: Json | undefined) => (typeof value === 'string' ? value : undefined);
const escape = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');

/** Loads a spec from a file or URL, with the documents it refers to. */
export async function loadSpec(source: string, fetchImpl: typeof fetch): Promise<Spec> {
  const url = /^https?:\/\//i.test(source) ? new URL(source) : pathToFileURL(resolve(localPath(source)));
  const root = await readDocument(url, fetchImpl);
  const external: Node = {};
  const pointers = new Map<string, string>([[url.href, '']]);
  const localize = async (value: Json, base: URL, prefix: string): Promise<void> => {
    if (Array.isArray(value)) {
      for (const item of value) await localize(item, base, prefix);
      return;
    }
    if (!isNode(value)) return;
    if (typeof value.$ref === 'string') {
      const [file = '', fragment = ''] = value.$ref.split('#', 2);
      if (file === '') {
        value.$ref = `#${prefix}${fragment}`;
      } else {
        const target = new URL(file, base);
        if (target.protocol !== url.protocol || target.host !== url.host) {
          throw new UsageError(`${name(base)} refers to ${target.href}, which is somewhere else, so it wasn't loaded`);
        }
        let pointer = pointers.get(target.href);
        if (pointer === undefined) {
          const key = String(pointers.size);
          pointer = `/${EXTERNAL}/${key}`;
          pointers.set(target.href, pointer);
          const document = await readDocument(target, fetchImpl, base);
          external[key] = document;
          await localize(document, target, pointer);
        }
        value.$ref = `#${pointer}${fragment}`;
      }
    }
    for (const child of Object.values(value)) await localize(child, base, prefix);
  };
  await localize(root, url, '');
  if (Object.keys(external).length > 0) root[EXTERNAL] = external;
  return parseSpec(root, source);
}

/** Git Bash writes `C:\\specs` as `/c/specs`, and doesn't always translate it for Windows programs. */
export const localPath = (path: string) => (process.platform === 'win32' ? path.replace(/^\/([a-z])(?=\/)/i, '$1:') : path);

const name = (url: URL) => (url.protocol === 'file:' ? fileURLToPath(url) : url.href);

async function readDocument(url: URL, fetchImpl: typeof fetch, from?: URL): Promise<Node> {
  const why = from ? `, which ${name(from)} refers to` : '';
  let body: string;
  try {
    if (url.protocol === 'file:') {
      body = await readFile(url, 'utf8');
    } else {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = await response.text();
    }
  } catch (error) {
    throw new UsageError(`can't read the spec ${name(url)}${why}: ${(error as Error).message}`);
  }
  let document: unknown;
  try {
    document = parse(body);
  } catch (error) {
    throw new UsageError(`${name(url)} isn't valid YAML or JSON: ${(error as Error).message}`);
  }
  if (!isNode(document)) throw new UsageError(`${name(url)} isn't an OpenAPI document`);
  return document;
}

export function parseSpec(doc: Node, source?: string): Spec {
  const label = source ?? 'the bundled spec';
  if (!isNode(doc.paths) || !text(doc.openapi)?.startsWith('3.1')) {
    throw new UsageError(`${label} isn't an OpenAPI 3.1 document`);
  }
  const operations: Operation[] = [];
  for (const [path, entry] of Object.entries(doc.paths)) {
    const item = deref(doc, entry);
    if (!isNode(item)) continue;
    for (const method of METHODS) {
      const node = item[method];
      if (!isNode(node)) continue;
      const parameters = new Map<string, Parameter>();
      for (const raw of [...list(item.parameters), ...list(node.parameters)]) {
        const parameter = deref(doc, raw);
        if (!isNode(parameter)) continue;
        const parsed = {
          name: String(parameter.name),
          in: String(parameter.in),
          required: parameter.required === true,
          unreleased: parameter['x-unreleased'] === true,
          description: text(parameter.description),
          schema: parameter.schema ?? {},
          example: parameter.example,
        };
        parameters.set(`${parsed.in} ${parsed.name}`, parsed);
      }
      operations.push({
        id: text(node.operationId),
        method: method.toUpperCase(),
        path,
        unreleased: node['x-unreleased'] === true || item['x-unreleased'] === true,
        node,
        parameters: [...parameters.values()],
      });
    }
  }
  return { source, version: isNode(doc.info) ? text(doc.info.version) : undefined, doc, operations };
}

export const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : []);

/** The value a JSON pointer such as `#/components/schemas/Game` names. */
export function lookup(doc: Node, ref: string): Json | undefined {
  let value: Json | undefined = doc;
  for (const part of ref.replace(/^#\/?/, '').split('/')) {
    if (part === '') continue;
    const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
    value = Array.isArray(value) ? value[Number(key)] : isNode(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  }
  return value;
}

/** Follows `value` while it is a reference. */
export function deref(doc: Node, value: Json | undefined): Json | undefined {
  for (let hops = 0; isNode(value) && typeof value.$ref === 'string'; hops++) {
    const target = lookup(doc, value.$ref);
    if (target === undefined || hops > 20) throw new UsageError(`the spec's reference ${value.$ref} leads nowhere`);
    value = target;
  }
  return value;
}

const segments = (path: string) => path.split('/').filter(Boolean);
export const isTemplate = (segment: string) => segment.includes('{');

/** The operations whose path matches, most literal first, so `/v1/leagues` beats `/v1/{league}`. */
export function matchPath(operations: Operation[], path: string): Operation[] {
  const want = segments(path);
  const matches = operations.filter((operation) => {
    const have = segments(operation.path);
    return have.length === want.length && have.every((segment, i) => isTemplate(segment) || segment === want[i]);
  });
  const shape = (operation: Operation) => segments(operation.path).map((segment) => (isTemplate(segment) ? '1' : '0')).join('');
  const best = matches.map(shape).sort()[0];
  return matches.filter((operation) => shape(operation) === best);
}

export function pathValues(operation: Operation, path: string): Record<string, string> {
  const values: Record<string, string> = {};
  const given = segments(path);
  segments(operation.path).forEach((segment, i) => {
    if (isTemplate(segment)) values[segment.replace(/[{}]/g, '')] = given[i]!;
  });
  return values;
}

export interface Reply {
  schema: Json | undefined;
  /** Where the schema is, for the validator. */
  pointer: string;
  example: Json | undefined;
  description: string | undefined;
}

/** What the operation's response with this status holds, or undefined when the spec doesn't list it. */
export function reply(spec: Spec, operation: Operation, status: string): Reply | undefined {
  const responses = operation.node.responses;
  if (!isNode(responses)) return undefined;
  const key = [status, `${status[0]}XX`, 'default'].find((candidate) => Object.hasOwn(responses, candidate));
  if (key === undefined) return undefined;
  const pathItem = (spec.doc.paths as Node)[operation.path];
  let pointer =
    isNode(pathItem) && typeof pathItem.$ref === 'string'
      ? `${pathItem.$ref}/${operation.method.toLowerCase()}/responses/${key}`
      : `#/paths/${escape(operation.path)}/${operation.method.toLowerCase()}/responses/${key}`;
  let node = responses[key];
  while (isNode(node) && typeof node.$ref === 'string') {
    pointer = node.$ref;
    node = lookup(spec.doc, pointer);
  }
  if (!isNode(node)) return undefined;
  const content = isNode(node.content) ? node.content : {};
  const type = Object.keys(content).find((candidate) => /[/+]json\b/.test(candidate));
  const media = type === undefined ? undefined : deref(spec.doc, content[type]);
  return {
    schema: isNode(media) ? media.schema : undefined,
    pointer: type === undefined ? pointer : `${pointer}/content/${escape(type)}/schema`,
    example: isNode(media) ? example(spec.doc, media) : undefined,
    description: text(node.description),
  };
}

export function example(doc: Node, media: Node): Json | undefined {
  if (media.example !== undefined) return media.example;
  const first = isNode(media.examples) ? deref(doc, Object.values(media.examples)[0]) : undefined;
  return isNode(first) ? first.value : undefined;
}

/** How `body` differs from the schema at `pointer`, or an empty list when it matches. */
export function mismatches(spec: Spec, pointer: string, body: Json): string[] {
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false, logger: false });
  formats.default(ajv);
  ajv.addSchema(spec.doc, 'spec');
  const encoded = pointer.split('/').map((part) => (part === '#' ? part : encodeURIComponent(decodeURIComponent(part)))).join('/');
  const validate = ajv.compile({ $ref: `spec${encoded}` });
  if (validate(body)) return [];
  return [...new Set((validate.errors ?? []).map((error) => {
    const detail = error.keyword === 'enum' ? `${error.message}: ${(error.params as { allowedValues: unknown[] }).allowedValues.join(', ')}` : error.message;
    return `${error.instancePath || '(body)'} ${detail}`;
  }))];
}
