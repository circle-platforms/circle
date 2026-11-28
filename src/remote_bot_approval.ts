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
  return `trust the ${keyType} host key ${fingerprint} of ${host}`;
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
