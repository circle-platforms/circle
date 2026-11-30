// The words of what the bot host asks a member to approve, in one place: the host writes each question in English with these
// functions, and the clients that show it in the member's own language (the desktop's page and the messaging adapter) read it
// back with `parseApprovalSummary` (the same module, which is why it imports nothing). The tool's name, the command, a secret's name
// and a device's address are the member's own words or the model's and stay as written in every language; only the words around them
// are the host's.

/** The most secrets a card names; one that takes more says how many are left out. */
export const SECRETS_NAMED_ON_CARD = 8;

/**
 * What a card says of a call that puts saved secrets in: which, by name, and that it asks every time. The call it is made from has
 * the names where the values would go: a value is never in it.
 */
export function secretsSentence(names: readonly string[] | undefined): string {
  if (!names?.length) return '';
  const shown = names.slice(0, SECRETS_NAMED_ON_CARD).join(', ');
  const more =
    names.length > SECRETS_NAMED_ON_CARD
      ? ` and ${names.length - SECRETS_NAMED_ON_CARD} more`
      : '';
  return `; puts your saved ${names.length > 1 ? 'secrets' : 'secret'} ${shown}${more} in, and asks every time`;
}

/** The question whether the bot may trust the host key of a device it has not met before it logs in. */
export function hostKeySummary(
  keyType: string,
  fingerprint: string,
  host: string,
): string {
  return `trust the ${keyType ? keyType + ' ' : ''}host key ${fingerprint} of ${host}`;
}

/**
 * The most of an entry's own words a question carries. An entry whose definition is longer is not asked about (`mcpEntryTooLong`):
 * he cannot agree to what he is not shown, and a cut would hide the end of a long command or its last header.
 */
export const MCP_DETAILS_MAX = 1500;

/** The fields of an entry that say what it would run or reach, which the question words itself; every other field is listed after them. */
const MCP_SHOWN_FIELDS = new Set([
  'type',
  'command',
  'args',
  'env',
  'url',
  'headers',
  'headersHelper',
]);

const flat = (value: unknown): string =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)))
    .replace(/\s+/g, ' ')
    .trim();

/** What an entry would run or reach, and with what, in one line: the whole definition as the file writes it, references and all. */
function mcpEntryDetails(config: Readonly<Record<string, unknown>>): {
  verb: 'run' | 'reach' | 'use';
  details: string;
} {
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const pairs = (value: unknown, join: string): string =>
    record(value)
      ? Object.entries(value)
          .map(([key, item]) => `${flat(key)}${join}${flat(item)}`)
          .join(', ')
      : '';
  const reaches = typeof config.url === 'string';
  const runs = typeof config.command === 'string';
  const main = runs
    ? [
        flat(config.command),
        ...(Array.isArray(config.args) ? config.args.map(flat) : []),
      ].join(' ')
    : reaches
      ? flat(config.url)
      : `an entry of type ${flat(config.type ?? 'unknown')}`;
  const env = pairs(config.env, '=');
  const headers = pairs(config.headers, ': ');
  const others = pairs(
    Object.fromEntries(
      Object.entries(config).filter(([key]) => !MCP_SHOWN_FIELDS.has(key)),
    ),
    '=',
  );
  const details = [
    main,
    ...(env ? [`[env ${env}]`] : []),
    ...(headers ? [`[headers ${headers}]`] : []),
    ...(typeof config.headersHelper === 'string'
      ? [`[headersHelper ${flat(config.headersHelper)}]`]
      : []),
    ...(others ? [`[other ${others}]`] : []),
  ].join(' ');
  return { verb: runs ? 'run' : reaches ? 'reach' : 'use', details };
}

/** Whether the question about this entry would have to leave part of its definition out, so that he cannot be asked about it. */
export function mcpEntryTooLong(
  config: Readonly<Record<string, unknown>>,
): boolean {
  return mcpEntryDetails(config).details.length > MCP_DETAILS_MAX;
}

/**
 * The question whether an entry of the workspace's `.mcp.json`, a file the model can write, may be connected: its name and what it
 * would start or connect to, as the file writes it, references and all, so that a secret it names shows by name and never as a value
 * (the bot does not fill them in), and any other field it sets; and that it stays unconnected until he agrees, and that his yes is
 * for exactly this definition. One line: a line break would break what reads the question back.
 */
export function mcpEntrySummary(
  name: string,
  config: Readonly<Record<string, unknown>>,
): string {
  const { verb, details } = mcpEntryDetails(config);
  return `connect the MCP server ${JSON.stringify(name)} from .mcp.json: it would ${verb} ${details}; ${MCP_ENTRY_TAIL}`;
}
export const MCP_ENTRY_TAIL =
  'not connected until you agree, and your yes is kept for exactly this definition';

/**
 * The question whether a saved password may be typed into a console that has no host key to confirm (Telnet). His yes is kept for
 * each of the passwords on that device, and the card says so.
 */
export function secretHostSummary(
  names: readonly string[],
  host: string,
): string {
  const many = names.length > 1;
  return `use the saved ${many ? 'passwords' : 'password'} ${names.join(', ')} on ${host}; your yes is kept for ${many ? 'each of them' : 'this password'} on this host`;
}

/** The secrets a card says a call puts in: the names it lists, and how many more there were than it lists. */
export interface ApprovalSecrets {
  names: string[];
  more: number;
}

/** What a question of the host says, taken apart so that a client can say its fixed words in the language of the member. */
export type ApprovalSummaryParts =
  /** A command (`execute`): the command, and its description in brackets if it had one, as the model wrote them. */
  | { kind: 'run'; text: string; secrets?: ApprovalSecrets }
  /** Any other call that puts saved secrets in: the call as the host wrote it, which holds no fixed word of its own. */
  | { kind: 'call'; text: string; secrets: ApprovalSecrets }
  | { kind: 'host_key'; keyType: string; fingerprint: string; host: string }
  | { kind: 'secret_host'; names: string[]; host: string }
  | {
      kind: 'mcp_entry';
      name: string;
      verb: 'run' | 'reach' | 'use';
      details: string;
    };

const NAME = '[A-Z][A-Z0-9_]*';
const NAMES = `${NAME}(?:, ${NAME})*`;
const SECRETS_TAIL = new RegExp(
  `; puts your saved (?:secret|secrets) (${NAMES})(?: and (\\d+) more)? in, and asks every time$`,
);
const SECRET_HOST = new RegExp(
  `^use the saved (?:password|passwords) (${NAMES}) on (\\S+); your yes is kept for (?:this password|each of them) on this host$`,
);
const HOST_KEY = /^trust the (?:(\S*) )?host key (\S+) of (\S+)$/;
const MCP_ENTRY = new RegExp(
  `^connect the MCP server ("(?:[^"\\\\]|\\\\.)*") from \\.mcp\\.json: it would (run|reach|use) ([\\s\\S]*); ${MCP_ENTRY_TAIL}$`,
);

/**
 * Reads back what `approvalSummary`, `hostKeySummary`, `secretHostSummary` and `mcpEntrySummary` wrote, by the tool the question
 * is for; nothing for words it does not know (an older host's, another tool's), which a client shows as they are.
 */
export function parseApprovalSummary(
  toolName: string,
  summary: string,
): ApprovalSummaryParts | undefined {
  if (toolName === 'mcp_connect') {
    const found = MCP_ENTRY.exec(summary);
    if (!found) return undefined;
    try {
      const name: unknown = JSON.parse(found[1]!);
      if (typeof name !== 'string') return undefined;
      return {
        kind: 'mcp_entry',
        name,
        verb: found[2] as 'run' | 'reach' | 'use',
        details: found[3]!,
      };
    } catch {
      return undefined;
    }
  }
  if (toolName === 'terminal_send') {
    const found = SECRET_HOST.exec(summary);
    if (found)
      return {
        kind: 'secret_host',
        names: found[1]!.split(', '),
        host: found[2]!,
      };
  }
  if (toolName === 'terminal_connect') {
    const found = HOST_KEY.exec(summary);
    if (found)
      return {
        kind: 'host_key',
        keyType: found[1] ?? '',
        fingerprint: found[2]!,
        host: found[3]!,
      };
  }
  const tail = SECRETS_TAIL.exec(summary);
  const secrets: ApprovalSecrets | undefined = tail
    ? { names: tail[1]!.split(', '), more: Number(tail[2] ?? 0) }
    : undefined;
  const text = tail ? summary.slice(0, tail.index) : summary;
  if (toolName === 'execute' && text.startsWith('run '))
    return {
      kind: 'run',
      text: text.slice(4),
      ...(secrets ? { secrets } : {}),
    };
  return secrets ? { kind: 'call', text, secrets } : undefined;
}
