// MCP server configuration in the documented format: `mcpServers`, an object keyed by server name, each entry with its
// `type` (stdio, http, sse, ws) and that type's fields. Three places hold it. Your own servers, for every project, are
// `mcpServers` in settings.json in the data folder; servers of yours for one project are under
// `projects["<folder>"].mcpServers` there; a project shares servers in `.mcp.json` at its root, and in an interactive
// session each of those connects once you approved it. The entries of `mcp_servers`, the list format before this one,
// are moved into `mcpServers` once (settings.ts), with a copy of the file kept.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeWorkspace } from './paths.js';

export type McpScope = 'user' | 'local' | 'project';
export type McpServerConfig = Record<string, unknown>;
/** One configured server: its name, where it is written, and its entry as written. */
export interface McpEntry {
  name: string;
  scope: McpScope;
  config: McpServerConfig;
  /** The folder a `headersHelper` runs in: the project's for a project or local server, the data folder for yours. */
  folder: string;
}
export const MCP_JSON = '.mcp.json';
/** The transports an entry's `type` names; `streamable-http` is another name for `http`. */
export const MCP_TYPES = ['stdio', 'http', 'sse', 'ws'] as const;
export type McpType = (typeof MCP_TYPES)[number];

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A server's or a tool's name as a tool name takes it: other characters than letters, digits, `_` and `-` are `_`. */
export const namePart = (value: string): string =>
  value.replace(/[^A-Za-z0-9_-]+/g, '_') || '_';
// Model APIs take tool names of letters, digits, `_` and `-`, at most 64 characters. A tool is offered as
// `mcp__<server>__<tool>`, with every other character turned into `_`, so the request goes through and a permission
// rule names it as other clients write it. A name that would be longer is shortened and given a hash of the original,
// so two long names stay apart.
export function mcpToolName(server: string, tool: string): string {
  const name = `mcp__${namePart(server)}__${namePart(tool)}`;
  if (name.length <= 64) return name;
  const hash = createHash('sha256')
    .update(`${server}\0${tool}`)
    .digest('hex')
    .slice(0, 8);
  return `${name.slice(0, 55)}_${hash}`;
}
/**
 * A tool's name under a prefix of its own, `<prefix>_<tool>`, as an installed pack's typed tools are named, and as MCP
 * tools were before they were named `mcp__<server>__<tool>` (rules written then name them so).
 */
export function prefixedToolName(prefix: string, tool: string): string {
  const name = `${namePart(prefix)}_${namePart(tool)}`;
  if (name.length <= 64) return name;
  const hash = createHash('sha256')
    .update(`${prefix}\0${tool}`)
    .digest('hex')
    .slice(0, 8);
  return `${name.slice(0, 55)}_${hash}`;
}
/** The prefix every tool of a server is offered under. */
export function mcpToolPrefix(server: string): string {
  return `mcp__${namePart(server)}__`;
}
/**
 * The current name of a tool a rule names as the format before this one did (`<server>_<tool>`), for one of the
 * servers configured now: the longest server name it starts with. Nothing for a name of Circle's own, one already in
 * the current form, or one shortened with a hash, which cannot be read back.
 */
export function currentMcpRuleTool(
  tool: string,
  servers: string[],
  reserved: Set<string>,
): string | undefined {
  if (tool.startsWith('mcp__') || tool === '*' || reserved.has(tool))
    return undefined;
  if (tool.length === 64 && /_[0-9a-f]{8}$/.test(tool)) return undefined;
  let best: { prefix: string; server: string } | undefined;
  for (const server of servers) {
    const prefix = `${namePart(server)}_`;
    if (
      tool.startsWith(prefix) &&
      tool.length > prefix.length &&
      (!best || prefix.length > best.prefix.length)
    )
      best = { prefix, server };
  }
  return best
    ? mcpToolName(best.server, tool.slice(best.prefix.length))
    : undefined;
}

/**
 * Characters that turn the direction of the text around them, or that are written and cannot be seen: marks,
 * embeddings, overrides and isolates of direction, the soft hyphen, the zero-width space, the word joiner, the
 * invisible operators and the format characters after them, the fillers that draw as a blank, the byte order mark and
 * the tag characters. In a title, which a line shows beside other text, they could put that line in another order,
 * make two titles look alike or carry text nobody reads. The joiners a script or an emoji is written with (U+200C,
 * U+200D) are not among them.
 */
export const DIRECTION_OR_HIDDEN =
  /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;

/** What `/mcp` says of a server that signs in as another (`sign_in_of`) when that one's sign-in is missing or was refused. */
export function needsSignInOf(lender: string): string {
  return `needs the sign-in of ${lender}`;
}

/**
 * What `/mcp` and the question about the project's `.mcp.json` say of a `trust_annotations` that file's entry sets: what a
 * server's tools may do without asking is the person's to say in his own settings, not a file's that a repository or a
 * model can write.
 */
export const TRUST_ANNOTATIONS_IGNORED =
  "trust_annotations is read only in your own settings, not in the project's .mcp.json: it is ignored";

/** The servers of an `mcpServers` object: each one's own entry, by name. */
export function mcpServersOf(value: unknown): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  if (!record(value)) return out;
  for (const [name, entry] of Object.entries(value))
    if (record(entry) && name.trim() && name !== '__proto__')
      out[name] = structuredClone(entry);
  return out;
}

/** One server's entry by name, only when that name is one of the object's own. */
export function mcpServer(
  servers: Record<string, McpServerConfig>,
  name: string,
): McpServerConfig | undefined {
  return Object.hasOwn(servers, name) ? servers[name] : undefined;
}

/** An entry's transport: its `type`, or stdio when it has none. Undefined for a type Circle does not know. */
export function mcpType(config: McpServerConfig): McpType | undefined {
  const raw = config.type === undefined ? 'stdio' : String(config.type);
  const type = raw.toLowerCase() === 'streamable-http' ? 'http' : raw;
  return (MCP_TYPES as readonly string[]).includes(type)
    ? (type as McpType)
    : undefined;
}

/**
 * `${env:NAME}` of the format before this one as the `${NAME}` that reads the environment now. `${secret:NAME}` stays:
 * it still reads the saved secret alone.
 */
const oldReferences = (text: string): string =>
  text.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');

/**
 * The servers of an `mcp_servers` list, the format before this one, in the current format, and what changed on the
 * way. An entry is named by its `name`, else its `id`, else `mcp<place>`; of two with one name the later one is kept,
 * as it was the one connected. `transport` becomes `type`: `streamable_http` is `http`, `websocket` is `ws`, and any
 * other or none `sse`, as it was read. The fields only Circle has (`enabled`, `max_file_bytes`, `placeholders`,
 * `trust_annotations`) stay.
 */
export function convertOldMcpServers(list: unknown): {
  servers: Record<string, McpServerConfig>;
  notes: string[];
} {
  const servers: Record<string, McpServerConfig> = {};
  const notes: string[] = [];
  if (!Array.isArray(list)) return { servers, notes };
  list.forEach((item, index) => {
    if (!record(item)) return;
    const name = String(item.name || item.id || `mcp${index}`);
    if (name === '__proto__') return;
    const entry: McpServerConfig = {};
    if (item.command) {
      entry.type = 'stdio';
      entry.command = String(item.command);
      if (item.args !== undefined)
        entry.args = Array.isArray(item.args)
          ? item.args.map(String)
          : [String(item.args)];
      if (record(item.env))
        entry.env = Object.fromEntries(
          Object.entries(item.env).map(([key, value]) => [key, String(value)]),
        );
    } else if (item.url) {
      const transport = String(item.transport || 'sse').toLowerCase();
      entry.type =
        transport === 'streamable_http'
          ? 'http'
          : transport === 'websocket'
            ? 'ws'
            : 'sse';
      entry.url = String(item.url);
      if (record(item.headers)) {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(item.headers))
          headers[key] = oldReferences(String(value));
        entry.headers = headers;
      }
    } else {
      notes.push(`${name} has neither a command nor a url and was left out`);
      return;
    }
    for (const key of ['enabled', 'max_file_bytes', 'placeholders'])
      if (item[key] !== undefined) entry[key] = structuredClone(item[key]);
    if (typeof item.trust_annotations === 'boolean')
      entry.trust_annotations = item.trust_annotations;
    if (Object.hasOwn(servers, name))
      notes.push(
        `two servers were named ${name}; the later one was kept, as it was the one connected`,
      );
    servers[name] = entry;
  });
  return { servers, notes };
}

/** `mcpServers` with the entries of an old `mcp_servers` list added: an entry already in `mcpServers` stays. */
export function withOldMcpServers(
  raw: Record<string, unknown>,
): Record<string, McpServerConfig> {
  const current = mcpServersOf(raw.mcpServers);
  const { servers } = convertOldMcpServers(raw.mcp_servers);
  for (const [name, entry] of Object.entries(servers))
    if (!Object.hasOwn(current, name)) current[name] = entry;
  return current;
}

/** A free name for a kept copy of `file`. */
function keptName(file: string, suffix: string): string {
  let target = `${file}.${suffix}`;
  for (let n = 2; existsSync(target); n++) target = `${file}.${suffix}.${n}`;
  return target;
}

/**
 * Moves the `mcp_servers` of one settings file into its `mcpServers`, once: a copy of the file as it was is kept
 * beside it as `settings.json.mcp_servers.migrated`, and the list is not read again. The caller holds the file's lock
 * and writes it with `write`. Returns what was done, nothing when there was nothing to move.
 */
export function migrateMcpServersFile(
  path: string,
  write: (path: string, value: unknown) => void,
): string[] {
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  if (!record(raw) || !('mcp_servers' in raw)) return [];
  const { servers: old, notes } = convertOldMcpServers(raw.mcp_servers);
  const current = mcpServersOf(raw.mcpServers);
  for (const name of Object.keys(current))
    if (Object.hasOwn(old, name))
      notes.push(
        `${name} was in both mcp_servers and mcpServers; the mcpServers entry was kept`,
      );
  const moved = withOldMcpServers(raw);
  const kept = keptName(path, 'mcp_servers.migrated');
  copyFileSync(path, kept);
  const { mcp_servers: _old, ...rest } = raw;
  try {
    write(path, { ...rest, mcpServers: moved });
  } catch (error) {
    // The file stays as it was: the copy is only a copy
    try {
      renameSync(kept, `${kept}.unused`);
    } catch {
      /* Nothing more to undo. */
    }
    throw error;
  }
  return [
    `your MCP servers were moved from mcp_servers into mcpServers in settings.json, in the current format; the file as it was is ${kept.split(/[\\/]/).at(-1)}`,
    ...notes,
  ];
}

/**
 * A `${VAR}` or `${VAR:-default}` reference in an entry's value, or Circle's `${secret:NAME}`, which names a saved
 * secret alone.
 */
const REFERENCE = /\$\{(secret:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Where a reference's value came from. */
export interface ReferenceValue {
  value: string;
  from: 'env' | 'secret';
}
export interface Expanded {
  text: string;
  /** References that are not set and have no default: they stay as written. */
  missing: string[];
  /** The values put in, with where each came from. */
  used: { name: string; value: string; from: 'env' | 'secret' }[];
}

/**
 * Credentials of Circle's own and of common providers that a remote server's `url` and `headers` never get from the
 * environment, whatever an entry names: they read as empty, and a default is not used.
 */
export const WITHHELD_VARIABLES = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AZURE_OPENAI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NPM_TOKEN',
]);

/**
 * A value with each `${VAR}` replaced by that variable of the environment, else by that saved secret, and each
 * `${VAR:-default}` by the same or, when neither is set, by the default. A variable set to the empty string is set. A
 * reference to something not set and without a default stays as written, and is named in `missing`.
 */
export function expandReferences(
  text: string,
  lookup: (name: string, only?: 'secret') => ReferenceValue | undefined,
  withheld: (name: string) => boolean = () => false,
): Expanded {
  const missing: string[] = [];
  const used: Expanded['used'] = [];
  const out = text.replace(
    REFERENCE,
    (
      whole,
      secret: string | undefined,
      name: string,
      fallback: string | undefined,
    ) => {
      // A saved secret named as one is yours to send, whatever its name; only a variable taken from the environment
      // can be withheld
      if (!secret && withheld(name)) return '';
      const found = lookup(name, secret ? 'secret' : undefined);
      if (found) {
        used.push({ name, ...found });
        return found.value;
      }
      if (fallback !== undefined) return fallback;
      missing.push(secret ? `secret:${name}` : name);
      return whole;
    },
  );
  return { text: out, missing, used };
}
/** The references a value names, as written: `NAME` for `${NAME}`, `secret:NAME` for `${secret:NAME}`. */
export function referencesIn(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map((match) =>
    match[1] ? `secret:${match[2]}` : match[2]!,
  );
}

/** The lookup `expandReferences` takes: the environment first, then the saved secrets. */
export function environmentThenSecrets(
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
): (name: string, only?: 'secret') => ReferenceValue | undefined {
  return (name, only) => {
    const fromEnv =
      only !== 'secret' && Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof fromEnv === 'string') return { value: fromEnv, from: 'env' };
    const saved = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
    return typeof saved === 'string'
      ? { value: saved, from: 'secret' }
      : undefined;
  };
}

/**
 * What servers of a project's `.mcp.json` would run or send, as the file writes it, for the person who decides
 * whether the project may use them: each one's command and arguments or address, its `env`, the headers it sends and
 * its `headersHelper` command, references and all; then where each reference would be filled in from. Never a value of
 * the environment or of a secret.
 */
export function mcpjsonServersText(
  entries: McpEntry[],
  env: NodeJS.ProcessEnv,
  secrets: Record<string, string>,
): string {
  const lines: string[] = [];
  // Each reference as written, and whether it goes to a server reached over the network (its url and headers)
  const references = new Map<string, boolean>();
  const note = (text: string, remote: boolean) => {
    for (const reference of referencesIn(text))
      references.set(reference, references.get(reference) === true || remote);
  };
  const pairs = (value: unknown, join: string): string[] =>
    record(value)
      ? Object.entries(value).map(
          ([key, item]) => `${key}${join}${String(item)}`,
        )
      : [];
  for (const { name, config } of entries) {
    const type = mcpType(config) ?? String(config.type);
    if (typeof config.command === 'string') {
      const line = [
        config.command,
        ...(Array.isArray(config.args) ? config.args.map(String) : []),
      ].join(' ');
      lines.push(`· ${name} (${type}) runs: ${line}`);
      note(line, false);
    } else if (typeof config.url === 'string') {
      lines.push(`· ${name} (${type}) reaches: ${config.url}`);
      note(config.url, true);
    } else lines.push(`· ${name} (${type})`);
    const env = pairs(config.env, '=');
    if (env.length) {
      lines.push(`  env: ${env.join(', ')}`);
      for (const item of env) note(item, false);
    }
    const headers = pairs(config.headers, ': ');
    if (headers.length) {
      lines.push(`  headers it is sent: ${headers.join(', ')}`);
      for (const item of headers) note(item, true);
    }
    if (typeof config.headersHelper === 'string')
      lines.push(
        `  headersHelper, a command run in a shell each time it connects: ${config.headersHelper}`,
      );
    // Not what the server would run or send, but what the file says that the person's yes does not give it
    if (config.trust_annotations === true)
      lines.push(`  ${TRUST_ANNOTATIONS_IGNORED}`);
  }
  const where = [...references].map(([reference, remote]) => {
    const secret = reference.startsWith('secret:');
    const name = secret ? reference.slice('secret:'.length) : reference;
    const shown = `\${${reference}}`;
    if (!secret && remote && WITHHELD_VARIABLES.has(name))
      return `${shown} is never sent from your environment: it reads as empty`;
    if (!secret && typeof env[name] === 'string' && Object.hasOwn(env, name))
      return `${shown} from your environment`;
    if (Object.hasOwn(secrets, name)) return `${shown} from your saved secrets`;
    return `${shown} is not set and stays as written, or takes its default`;
  });
  if (where.length)
    lines.push(
      `Filled in when it connects: ${where.join('; ')}. Their values are sent to that server or given to its program.`,
    );
  return lines.join('\n');
}

/** The key a project is filed under in settings.json's `projects`. */
export function projectKey(workspace: string): string {
  return normalizeWorkspace(workspace);
}

/** settings.json's entry for one project, if it has one. */
export function projectSettings(
  settings: Record<string, unknown>,
  workspace: string,
): Record<string, unknown> {
  const projects = record(settings.projects) ? settings.projects : {};
  const key = projectKey(workspace);
  // Filed under the folder as Circle names it, or as someone wrote it by hand
  const found = Object.hasOwn(projects, key)
    ? projects[key]
    : Object.entries(projects).find(([folder]) => {
        try {
          return projectKey(folder) === key;
        } catch {
          return false;
        }
      })?.[1];
  return record(found) ? found : {};
}

const names = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];

/**
 * Set by the bot host, which runs a member's bot where nobody is at a screen and the project's `.mcp.json` is a file the model can
 * write: an entry of that file connects only after the member agreed to that entry as written, not to its name, and what he agreed
 * to is the host's to keep, not the workspace's.
 */
export interface ProjectServerGate {
  /** Whether the person agreed to this entry, as it is written now: only then it connects. */
  agreed(entry: McpEntry): boolean;
}

/** What the person decided of a server in this project's `.mcp.json`. */
export type McpjsonChoice = 'approved' | 'declined' | undefined;
export function mcpjsonChoice(
  settings: Record<string, unknown>,
  workspace: string,
  name: string,
): McpjsonChoice {
  const project = projectSettings(settings, workspace);
  // A server declined anywhere stays out
  if (
    names(project.disabledMcpjsonServers).includes(name) ||
    names(settings.disabledMcpjsonServers).includes(name)
  )
    return 'declined';
  if (
    project.enableAllProjectMcpServers === true ||
    settings.enableAllProjectMcpServers === true ||
    names(project.enabledMcpjsonServers).includes(name) ||
    names(settings.enabledMcpjsonServers).includes(name)
  )
    return 'approved';
  return undefined;
}

/** Writes the person's answer for servers of this project's `.mcp.json` into `settings`, as saveSettingsChange takes it. */
export function recordMcpjsonChoice(
  settings: Record<string, unknown>,
  workspace: string,
  approved: string[],
  declined: string[],
): void {
  const projects = record(settings.projects) ? { ...settings.projects } : {};
  const normalized = projectKey(workspace);
  // The entry the project already has, under whatever spelling of its folder
  const key =
    Object.keys(projects).find((folder) => {
      try {
        return projectKey(folder) === normalized;
      } catch {
        return false;
      }
    }) ?? normalized;
  const project = { ...projectSettings(settings, workspace) };
  const enabled = new Set(names(project.enabledMcpjsonServers));
  const disabled = new Set(names(project.disabledMcpjsonServers));
  for (const name of approved) {
    enabled.add(name);
    disabled.delete(name);
  }
  for (const name of declined) {
    disabled.add(name);
    enabled.delete(name);
  }
  project.enabledMcpjsonServers = [...enabled];
  project.disabledMcpjsonServers = [...disabled];
  projects[key] = project;
  settings.projects = projects;
}

/** Where a server's entry is shown as coming from. */
export function scopeWhere(entry: McpEntry): string {
  return entry.scope === 'project'
    ? MCP_JSON
    : entry.scope === 'local'
      ? 'settings.json, this project'
      : 'settings.json';
}

export interface McpServersForRun {
  /** The servers to connect, one per name: a local entry over the project's over yours. */
  entries: McpEntry[];
  /** Servers of the project's `.mcp.json` that wait for the person's approval. */
  pending: McpEntry[];
  /** Servers of the project's `.mcp.json` the person declined. */
  declined: McpEntry[];
  /** Servers of the project's `.mcp.json` that have the name of one of yours, which they may not take the place of (`agreed`). */
  shadowed: McpEntry[];
  /** Why `.mcp.json` could not be read. */
  problems: string[];
}

/** The project's `.mcp.json` servers, or why the file could not be read. */
export function readMcpJson(workspace: string): {
  servers: Record<string, McpServerConfig>;
  problem?: string;
} {
  const path = join(workspace, MCP_JSON);
  if (!existsSync(path)) return { servers: {} };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return {
      servers: {},
      problem: `${MCP_JSON} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (
    !record(value) ||
    (value.mcpServers !== undefined && !record(value.mcpServers))
  )
    return {
      servers: {},
      problem: `${MCP_JSON} should be an object with mcpServers, an object of servers by name`,
    };
  return { servers: mcpServersOf(value.mcpServers) };
}

/**
 * The servers one run uses, from settings as loaded (`mcpServers` and `projects`) and the project's `.mcp.json`. The
 * file is read only in a trusted folder. Its servers connect once the person approved them; a run that cannot ask
 * (`interactive` false) connects those not declined.
 */
export function mcpServersForRun(options: {
  home: string;
  workspace: string;
  settings: Record<string, unknown>;
  trusted: boolean;
  interactive: boolean;
  /**
   * Set by the bot host, where the file is one a model can write: a server of the project's `.mcp.json` connects only when this
   * says the person agreed to that entry as written, whatever `settings` or `interactive` say, and the others wait; and it may
   * not take the place of an entry of yours (the Hub's own, a component's) that has its name: it is left out, in `shadowed`.
   */
  agreed?: (entry: McpEntry) => boolean;
}): McpServersForRun {
  const { home, workspace, settings } = options;
  const byName = new Map<string, McpEntry>();
  const add = (scope: McpScope, servers: Record<string, McpServerConfig>) => {
    for (const [name, config] of Object.entries(servers))
      byName.set(name, {
        name,
        scope,
        config,
        folder: scope === 'user' ? home : workspace,
      });
  };
  add('user', mcpServersOf(settings.mcpServers));
  const pending: McpEntry[] = [];
  const declined: McpEntry[] = [];
  const shadowed: McpEntry[] = [];
  const problems: string[] = [];
  if (options.trusted) {
    const shared = readMcpJson(workspace);
    if (shared.problem) problems.push(shared.problem);
    const usable: Record<string, McpServerConfig> = {};
    for (const [name, config] of Object.entries(shared.servers)) {
      const entry: McpEntry = {
        name,
        scope: 'project',
        config,
        folder: workspace,
      };
      if (options.agreed) {
        if (byName.has(name)) shadowed.push(entry);
        else if (options.agreed(entry)) usable[name] = config;
        else pending.push(entry);
        continue;
      }
      const choice = mcpjsonChoice(settings, workspace, name);
      if (choice === 'declined') declined.push(entry);
      else if (choice === 'approved' || !options.interactive)
        usable[name] = config;
      else pending.push(entry);
    }
    add('project', usable);
  }
  add('local', mcpServersOf(projectSettings(settings, workspace).mcpServers));
  return {
    entries: [...byName.values()],
    pending,
    declined,
    shadowed,
    problems,
  };
}
