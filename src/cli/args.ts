/** A mistake in how the command was called. The CLI prints its message and exits 2. */
export class UsageError extends Error {}

export interface Args {
  words: string[];
  spec: string | undefined;
  baseUrl: string | undefined;
  key: string | undefined;
  timeout: string | undefined;
  method: string | undefined;
  data: string | undefined;
  /** `-q name=value` pairs. */
  query: Array<[string, string]>;
  /** Flags that aren't the CLI's own, which the called operation's parameters must name. */
  params: Array<{ name: string; value: string | undefined }>;
  preview: boolean;
  strict: boolean;
  include: boolean;
  json: boolean;
  pretty: boolean;
  help: boolean;
  version: boolean;
}

const switches = {
  '--preview': 'preview',
  '--strict': 'strict',
  '--include': 'include',
  '-i': 'include',
  '--json': 'json',
  '--pretty': 'pretty',
  '--help': 'help',
  '-h': 'help',
  '--version': 'version',
} as const;

const options = {
  '--spec': 'spec',
  '--base-url': 'baseUrl',
  '--key': 'key',
  '--timeout': 'timeout',
  '--method': 'method',
  '-X': 'method',
  '--data': 'data',
  '-d': 'data',
} as const;

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    words: [],
    spec: undefined,
    baseUrl: undefined,
    key: undefined,
    timeout: undefined,
    method: undefined,
    data: undefined,
    query: [],
    params: [],
    preview: false,
    strict: false,
    include: false,
    json: false,
    pretty: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      args.words.push(...argv.slice(i + 1));
      break;
    }
    if (!/^-[^\d]/.test(arg)) {
      args.words.push(arg);
      continue;
    }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    const following = () => {
      const next = argv[i + 1];
      if (next === undefined || /^-[^\d]/.test(next)) return undefined;
      i++;
      return next;
    };
    if (Object.hasOwn(switches, flag)) {
      if (inline !== undefined) throw new UsageError(`${flag} doesn't take a value`);
      args[switches[flag as keyof typeof switches]] = true;
    } else if (Object.hasOwn(options, flag)) {
      const value = inline ?? following();
      if (!value) throw new UsageError(`${flag} needs a value`);
      args[options[flag as keyof typeof options]] = value;
    } else if (flag === '-q' || flag === '--query') {
      const pair = inline ?? following() ?? '';
      const split = pair.indexOf('=');
      if (split < 1) throw new UsageError(`${flag} needs name=value`);
      args.query.push([pair.slice(0, split), pair.slice(split + 1)]);
    } else if (flag.startsWith('--')) {
      args.params.push({ name: flag.slice(2), value: inline ?? following() });
    } else {
      throw new UsageError(`unknown flag ${flag}`);
    }
  }
  return args;
}
