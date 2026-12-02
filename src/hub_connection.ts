// Connecting a Circle Hub by its address, for the bundled Hub extension. Nothing here signs in: the Hub is an ordinary
// MCP server entry named HUB_SERVER, and its sign-in is the MCP authorization of any server (mcp_loader.ts), by device
// code where the Hub offers it. This only finds the Hub's MCP endpoint from what a person typed, and writes, or removes,
// that entry. No address is built in: there is none until a person types one.
import { hostname } from 'node:os';
import type { CircleSettings } from './settings.js';
import { DIRECTION_OR_HIDDEN, mcpServer } from './mcp_config.js';
import { parseMinCircleVersion } from './circle_version_gate.js';
import { untrustedCertificateOf } from './tls_trust.js';

/**
 * A component the Hub hosts, as its discovery document lists it (`components`): a service of its own with an MCP
 * endpoint on the Hub's own origin, reached with the caller's own Hub sign-in.
 */
export interface HubComponent {
  /** Its own name: lowercase letters, digits and hyphens, at most 64 characters. */
  id: string;
  /** A short name for people, at most 120 characters. */
  title: string;
  /** The absolute address of its MCP endpoint (streamable HTTP). */
  endpoint: string;
}

/** The components a Hub lists, and what Circle left out of its list. */
export interface HubComponents {
  components: HubComponent[];
  /** One short line each, saying which and why. */
  leftOut: string[];
}

export interface HubDiscoveryInfo {
  endpoint: string;
  minCircleVersion?: string;
  /** The components the Hub lists that are valid and on its own origin; absent when it lists none. */
  components?: HubComponent[];
  /** What the Hub listed and Circle left out, one short line each saying which and why; absent when nothing was. */
  componentsLeftOut?: string[];
}

export type HubLoginFailureCode =
  'invalid_credentials' | 'account_disabled' | 'rate_limited' | 'login_failed';

export class HubLoginError extends Error {
  constructor(
    readonly code: HubLoginFailureCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HubLoginError';
  }
}

export type HubLoginOutcome =
  | {
      kind: 'authenticated';
      endpoint: string;
      origin: string;
      session: {
        token: string;
        tokenId?: string;
        username: string;
        userId?: string;
        expiresAt?: string;
        label?: string;
      };
    }
  | {
      kind: 'must_change_password';
      endpoint: string;
      origin: string;
      message: string;
    };

export function defaultHubDeviceLabel(): string {
  const host = (hostname().split('.')[0] ?? '').slice(0, 60);
  return host ? `Circle on ${host}` : 'Circle';
}

function stringField(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = obj?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export async function loginToHub(options: {
  addressOrEndpoint: string;
  username: string;
  password: string;
  label?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<HubLoginOutcome> {
  const fetcher = options.fetcher ?? fetch;
  const username = options.username.trim();
  if (!username)
    throw new HubLoginError(
      'invalid_credentials',
      400,
      'Enter your user name.',
    );
  if (!options.password)
    throw new HubLoginError('invalid_credentials', 400, 'Enter your password.');
  let endpoint: string;
  const raw = options.addressOrEndpoint.trim();
  if (/^https?:\/\/[^/?#]+\/mcp\/?$/i.test(raw)) {
    endpoint = new URL(raw).href;
  } else {
    endpoint = await findHub(raw, fetcher, options.signal);
  }
  const origin = new URL(endpoint).origin;
  const loginUrl = new URL('/api/circle-login/v1', origin).href;
  const label = options.label?.trim() || defaultHubDeviceLabel();
  const response = await fetcher(loginUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username,
      password: options.password,
      label,
    }),
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout(FIND_TIMEOUT_MS),
  });
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = await response.json();
    if (isPlainObject(parsed)) body = parsed;
  } catch {
    body = undefined;
  }
  if (response.ok) {
    const token = stringField(body, 'token');
    if (!token)
      throw new HubLoginError(
        'login_failed',
        response.status,
        'Hub login response did not return a token.',
      );
    return {
      kind: 'authenticated',
      endpoint,
      origin,
      session: {
        token,
        tokenId: stringField(body, 'token_id'),
        username: stringField(body, 'username') ?? username,
        userId: stringField(body, 'user_id'),
        expiresAt: stringField(body, 'expires_at'),
        label,
      },
    };
  }
  const errorCode = stringField(body, 'error');
  const message = stringField(body, 'message');
  if (
    response.status === 403 &&
    (errorCode === 'must_change_password' ||
      body?.must_change_password === true)
  ) {
    return {
      kind: 'must_change_password',
      endpoint,
      origin,
      message:
        message ||
        'You must change your initial password on the Hub page before connecting.',
    };
  }
  if (response.status === 403 && errorCode === 'account_disabled') {
    throw new HubLoginError(
      'account_disabled',
      403,
      message || '无权限：这个账号已停用。请联系管理员。',
    );
  }
  if (response.status === 401) {
    throw new HubLoginError(
      'invalid_credentials',
      401,
      message || 'Invalid Hub user name or password.',
    );
  }
  if (response.status === 429) {
    throw new HubLoginError(
      'rate_limited',
      429,
      message || 'Too many failed sign-in attempts. Wait and try again.',
    );
  }
  throw new HubLoginError(
    'login_failed',
    response.status,
    message || `Hub login failed (HTTP ${response.status}).`,
  );
}

/** The name of the MCP server entry the Hub extension keeps. */
export const HUB_SERVER = 'Hub';
/** The port a Circle Hub listens on unless it is told another (circle-hub's DEFAULT_PORT). */
export const HUB_PORT = 7420;
/** How long finding a Hub at an address may take. */
const FIND_TIMEOUT_MS = 10_000;
/** The most a document a Hub answers with at its address may be: its discovery document is a few kilobytes. */
export const MAX_HUB_DOCUMENT_BYTES = 256 * 1024;

export class HubAddressError extends Error {}

/**
 * The addresses to try for what a person typed: as typed when it names http or https, otherwise https first and then
 * http, since a Hub on an internal address often serves plain HTTP. A path of `/` or `/mcp` is the Hub itself. An
 * address without a port is tried at its scheme's own port and then at the Hub's, HUB_PORT, so the Hub's IP address
 * alone finds it.
 */
export function hubCandidates(typed: string): URL[] {
  const value = typed.trim();
  if (!value || value.length > 2048 || /\s/.test(value))
    throw new HubAddressError('type the address of a Circle Hub');
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  const raw = schemed ? [value] : [`https://${value}`, `http://${value}`];
  const origins = raw.map((candidate) => {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      throw new HubAddressError('that is not a web address');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new HubAddressError(
        'a Hub address starts with https:// or http://',
      );
    if (url.username || url.password)
      throw new HubAddressError(
        'a Hub address carries no user name or password',
      );
    if (url.search || url.hash)
      throw new HubAddressError('a Hub address has no query or fragment');
    if (url.pathname !== '/' && url.pathname !== '/mcp')
      throw new HubAddressError('type the Hub address without a path');
    return new URL(url.origin);
  });
  // A port typed, or a scheme's own that is the Hub's, leaves nothing more to try
  if (origins.some((url) => url.port !== '')) return origins;
  return [
    ...origins,
    ...origins.map((url) => {
      const withPort = new URL(url.href);
      withPort.port = String(HUB_PORT);
      return withPort;
    }),
  ];
}

/** What a component's own name is: lowercase letters, digits and hyphens, at most 64 characters. */
const COMPONENT_ID = /^[a-z0-9-]{1,64}$/;
/** The longest title a component has. */
const COMPONENT_TITLE_MAX = 120;
/**
 * Control characters, which a title that a notice shows must not carry; nor may it carry a character that turns the
 * direction of the line it stands in or that cannot be seen.
 */
const CONTROL_CHARACTERS = new RegExp(
  '[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]|' +
    DIRECTION_OR_HIDDEN.source,
  'u',
);
/** The most components taken from one Hub: a Hub that lists more than this is not hosting what Circle can use. */
export const MAX_HUB_COMPONENTS = 16;
/** The most lines said of what was left out; the rest are counted. */
const LEFT_OUT_LINES = 8;

/**
 * The components a discovery document lists (`components`, absent when the Hub hosts none). Each is taken only when it
 * has a valid id and title and an address on the Hub's own origin (the rule of `mcp.endpoint`), is not the Hub's own
 * endpoint, and is listed once; what is not taken is said, one line each, and the others are still taken.
 */
export function parseHubComponents(
  raw: unknown,
  origin: URL,
  hubEndpoint: string,
): HubComponents {
  const components: HubComponent[] = [];
  const leftOut: string[] = [];
  let more = 0;
  const left = (line: string): void => {
    if (leftOut.length < LEFT_OUT_LINES) leftOut.push(line);
    else more++;
  };
  if (raw !== undefined) {
    if (!Array.isArray(raw)) left('its list of components is not a list');
    else {
      const ids = new Set<string>();
      const addresses = new Map<string, string>();
      const hub = new URL(hubEndpoint).href;
      raw.forEach((item: unknown, index) => {
        const id =
          isPlainObject(item) &&
          typeof item.id === 'string' &&
          COMPONENT_ID.test(item.id)
            ? item.id
            : undefined;
        const refuse = (why: string): void =>
          left(`${id ?? `component ${index + 1}`}: ${why}`);
        if (!isPlainObject(item)) return refuse('it is not a component');
        if (id === undefined)
          return refuse(
            'its id is not 1 to 64 lowercase letters, digits and hyphens',
          );
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (
          !title ||
          title.length > COMPONENT_TITLE_MAX ||
          CONTROL_CHARACTERS.test(title)
        )
          return refuse(
            `its title is not a short text of ${COMPONENT_TITLE_MAX} characters at most`,
          );
        let url: URL;
        try {
          if (typeof item.endpoint !== 'string') throw new TypeError('address');
          url = new URL(item.endpoint);
        } catch {
          return refuse('its address is not a web address');
        }
        if (
          (url.protocol !== 'http:' && url.protocol !== 'https:') ||
          url.username ||
          url.password ||
          url.hash
        )
          return refuse('its address is not a plain http or https address');
        if (url.origin !== origin.origin)
          return refuse("its address is not on the Hub's own origin");
        if (url.href === hub)
          return refuse("its address is the Hub's own endpoint");
        if (ids.has(id)) return refuse('it is listed twice');
        const same = addresses.get(url.href);
        if (same !== undefined)
          return refuse(`its address is the one of ${same}`);
        if (components.length >= MAX_HUB_COMPONENTS)
          return refuse(
            `more than ${MAX_HUB_COMPONENTS} components are listed`,
          );
        ids.add(id);
        addresses.set(url.href, id);
        components.push({ id, title, endpoint: url.href });
      });
    }
  }
  if (more) leftOut.push(`and ${more} more`);
  return { components, leftOut };
}

/** The MCP endpoint a Hub's discovery names, when it is on the Hub's own origin. */
function sameOrigin(raw: unknown, origin: URL): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const url = new URL(raw);
    return url.origin === origin.origin ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The text of an answer, or undefined when it is longer than `max` bytes: what is read of a longer one is dropped, and the
 * connection is not read further.
 */
async function boundedText(
  response: Response,
  max: number,
): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(part.value);
    }
  } catch {
    return undefined;
  }
  // As Response.json reads it: UTF-8, and a byte order mark is not part of the text
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

async function json(
  url: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (untrustedCertificateOf(error)) throw error;
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const text = await boundedText(response, MAX_HUB_DOCUMENT_BYTES);
  if (text === undefined) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

/**
 * What the Hub at `origin` says of itself: its MCP endpoint, the minimum Circle version and the components it lists, or
 * undefined when no Hub answers there. `documented` is true when that came from its discovery document, whose
 * `components` is the whole of what it hosts, and false for a server that answers only the protected-resource metadata
 * of its `/mcp`, which says nothing of components.
 */
async function readHub(
  origin: URL,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<{ info: HubDiscoveryInfo; documented: boolean } | undefined> {
  const discovery = await json(
    new URL('/.well-known/knowledge-sync', origin).href,
    fetcher,
    signal,
  );
  const mcp = discovery?.mcp as Record<string, unknown> | undefined;
  const endpoint =
    discovery?.schema === 'knowledge-sync-discovery@1'
      ? sameOrigin(mcp?.endpoint, origin)
      : undefined;
  if (endpoint) {
    const minCircleVersion = parseMinCircleVersion(
      discovery?.min_circle_version,
    );
    const { components, leftOut } = parseHubComponents(
      discovery?.components,
      origin,
      endpoint,
    );
    return {
      documented: true,
      info: {
        endpoint,
        ...(minCircleVersion ? { minCircleVersion } : {}),
        ...(components.length ? { components } : {}),
        ...(leftOut.length ? { componentsLeftOut: leftOut } : {}),
      },
    };
  }
  const resource = await json(
    new URL('/.well-known/oauth-protected-resource/mcp', origin).href,
    fetcher,
    signal,
  );
  const resourceEndpoint = sameOrigin(resource?.resource, origin);
  return resourceEndpoint
    ? { documented: false, info: { endpoint: resourceEndpoint } }
    : undefined;
}

/** The MCP endpoint (and optional minimum Circle version) of the Hub at `origin`, or undefined when no Hub answers there. */
async function hubAt(
  origin: URL,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<HubDiscoveryInfo | undefined> {
  return (await readHub(origin, fetcher, signal))?.info;
}

/**
 * The components the Hub whose MCP endpoint is `endpoint` lists now, read from its discovery document, as they are
 * when a person connects it. Nothing when that origin does not answer with a discovery document naming this endpoint
 * (it is not reachable, or it is not this Hub): what is kept for the Hub then stays as it is.
 */
export async function hubComponentsAt(
  endpoint: string,
  fetcher: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(FIND_TIMEOUT_MS),
): Promise<HubComponents | undefined> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  let read: Awaited<ReturnType<typeof readHub>>;
  try {
    read = await readHub(new URL(url.origin), fetcher, signal);
  } catch {
    return undefined;
  }
  if (!read?.documented || new URL(read.info.endpoint).href !== url.href)
    return undefined;
  return {
    components: read.info.components ?? [],
    leftOut: read.info.componentsLeftOut ?? [],
  };
}

/**
 * The MCP endpoint (and optional minimum Circle version) of the Hub at `typed`.
 */
export async function findHubWithDiscovery(
  typed: string,
  fetcher: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(FIND_TIMEOUT_MS),
): Promise<HubDiscoveryInfo> {
  const candidates = hubCandidates(typed);
  const answers = candidates.map((origin) =>
    hubAt(origin, fetcher, signal).then(
      (found) => ({ found, error: undefined as unknown }),
      (error: unknown) => ({ found: undefined, error }),
    ),
  );
  let certError: unknown;
  for (const answer of answers) {
    const result = await answer;
    if (result.found) return result.found;
    if (result.error && untrustedCertificateOf(result.error) && !certError) {
      certError = result.error;
    }
  }
  signal.throwIfAborted();
  if (certError) throw certError;
  const origins = candidates.map((url) => url.origin);
  throw new HubAddressError(
    `no Circle Hub answers at ${origins.length > 1 ? origins.slice(0, -1).join(', ') + ' or ' + origins.at(-1) : origins[0]}`,
  );
}

/**
 * The MCP endpoint of the Hub at `typed`. A Hub publishes it in its knowledge-sync discovery
 * (`/.well-known/knowledge-sync`, `mcp.endpoint`); a server that answers only the protected-resource metadata of its
 * `/mcp` (RFC 9728) is taken by that. Anything else is not a Hub. Every candidate address is asked at once, so one that
 * never answers costs no more than the wait for the others; the first of them in hubCandidates' order that is a Hub
 * is the one taken.
 */
export async function findHub(
  typed: string,
  fetcher: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(FIND_TIMEOUT_MS),
): Promise<string> {
  return (await findHubWithDiscovery(typed, fetcher, signal)).endpoint;
}

/** The Hub entry's endpoint in `settings`, if there is one. */
export function hubEndpoint(settings: CircleSettings): string | undefined {
  const url = mcpServer(settings.mcpServers, HUB_SERVER)?.url;
  return typeof url === 'string' && url ? url : undefined;
}

/**
 * The placeholders the Hub entry names (mcp_placeholders.ts): a Hub's own skills write the Hub's endpoint and token as
 * `%HUB_URL%` and `%HUB_TOKEN%`, so a program they run reaches the Hub with the person's own sign-in.
 */
export const HUB_PLACEHOLDERS = { url: 'HUB_URL', token: 'HUB_TOKEN' } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameEndpoint(existingUrl: unknown, nextEndpoint: string): boolean {
  if (typeof existingUrl !== 'string') return false;
  try {
    return new URL(existingUrl).href === new URL(nextEndpoint).href;
  } catch {
    return false;
  }
}

/** The MCP entry of a Hub at this endpoint, saved under HUB_SERVER: the one the desktop's Hub page and `/hub` save. */
export function hubEntry(
  endpoint: string,
  headers?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'http',
    url: endpoint,
    enabled: true,
    placeholders: { ...HUB_PLACEHOLDERS },
    ...(headers ? { headers: { ...headers } } : {}),
  };
}

/**
 * The MCP entry for `endpoint` given existing `settings`, keeping `headers` when reconnecting to the same endpoint.
 */
export function hubEntryFor(
  settings: CircleSettings,
  endpoint: string,
): Record<string, unknown> {
  const existing = settings.mcpServers
    ? mcpServer(settings.mcpServers, HUB_SERVER)
    : undefined;
  const headers =
    existing &&
    sameEndpoint(existing.url, endpoint) &&
    isPlainObject(existing.headers)
      ? existing.headers
      : undefined;
  return hubEntry(endpoint, headers);
}

/** The prefix of the names of the entries that stand for a Hub's components: `Hub-<id>`. */
export const HUB_COMPONENT_PREFIX = `${HUB_SERVER}-`;
/** The member of such an entry that says which component it is: Circle's own, the loader does not read it. */
const HUB_COMPONENT_FIELD = 'hub_component';

/** The name of the MCP server entry that stands for the component `id` of the Hub. */
export function hubComponentName(id: string): string {
  return HUB_COMPONENT_PREFIX + id;
}

/**
 * The id of the component an entry stands for, when the entry is one the Hub extension keeps: its name, its
 * `hub_component` and its `sign_in_of` agree. An entry of the person's that merely has such a name is not one.
 */
export function hubComponentId(
  name: string,
  entry: unknown,
): string | undefined {
  if (!isPlainObject(entry)) return undefined;
  const id = entry[HUB_COMPONENT_FIELD];
  return typeof id === 'string' &&
    COMPONENT_ID.test(id) &&
    entry.sign_in_of === HUB_SERVER &&
    name === hubComponentName(id)
    ? id
    : undefined;
}

/**
 * The MCP entry of one component of the Hub: an ordinary HTTP entry at the component's endpoint that signs in as the
 * Hub's entry (`sign_in_of`, mcp.md), so it asks for no sign-in of its own, and whose read-only tools run as reads
 * (`trust_annotations`: the Hub's own components say truly what their tools do; those that ask for the person still ask).
 * It carries the component's title, which the conversation and `/mcp` show beside its name. An entry of the component
 * that is kept already keeps what the person gave it, such as `"enabled": false`.
 */
export function hubComponentEntry(
  component: HubComponent,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const kept =
    existing && hubComponentId(hubComponentName(component.id), existing)
      ? existing
      : {};
  return {
    ...kept,
    type: 'http',
    url: component.endpoint,
    enabled: kept.enabled ?? true,
    trust_annotations: kept.trust_annotations ?? true,
    sign_in_of: HUB_SERVER,
    title: component.title,
    [HUB_COMPONENT_FIELD]: component.id,
  };
}

/** The entries in `settings` that stand for a Hub's components, by name. */
export function hubComponentEntries(
  settings: CircleSettings,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(settings.mcpServers).filter(
      ([name, entry]) => hubComponentId(name, entry) !== undefined,
    ),
  );
}

/** What bringing the entries of a Hub's components in line with what it lists changed, by entry name. */
export interface HubComponentSync {
  added: string[];
  /** Listed differently now: its address. */
  changed: string[];
  /** The Hub no longer lists them. */
  removed: string[];
  /** Not made: the person has an entry of that name that is not the Hub extension's, and it is left as it is. */
  conflicts: string[];
}

/**
 * Brings the entries of the Hub's components in `settings` in line with `components`, what the Hub at `endpoint` lists:
 * one entry for each, added or made to say what the Hub says now, and each that the Hub does not list taken away. What
 * the person gave an entry stays, an entry he switched off stays off, and an entry of his own is never touched. A
 * component whose address is not on the Hub's own origin gets none.
 */
export function syncHubComponents(
  settings: CircleSettings,
  endpoint: string,
  components: HubComponent[],
): HubComponentSync {
  const done: HubComponentSync = {
    added: [],
    changed: [],
    removed: [],
    conflicts: [],
  };
  const origin = new URL(endpoint).origin;
  const wanted = new Map<string, HubComponent>();
  for (const component of components)
    if (new URL(component.endpoint).origin === origin)
      wanted.set(hubComponentName(component.id), component);
  const servers = { ...settings.mcpServers };
  for (const [name, entry] of Object.entries(servers))
    if (hubComponentId(name, entry) !== undefined && !wanted.has(name)) {
      delete servers[name];
      done.removed.push(name);
    }
  for (const [name, component] of wanted) {
    const existing = mcpServer(servers, name);
    if (
      existing !== undefined &&
      hubComponentId(name, existing) === undefined
    ) {
      done.conflicts.push(name);
      continue;
    }
    const entry = hubComponentEntry(component, existing);
    if (existing === undefined) done.added.push(name);
    else if (JSON.stringify(existing) !== JSON.stringify(entry))
      done.changed.push(name);
    else continue;
    servers[name] = entry;
  }
  if (done.added.length || done.changed.length || done.removed.length)
    settings.mcpServers = servers;
  return done;
}

/**
 * syncHubComponents for a listing that was read while Circle went on. By the time the listing is in hand the Hub may have
 * been removed, or its entry may name another Hub: its components go with its entry, so nothing is added or changed then,
 * and undefined says so. (Removing the Hub while a listing was being read used to leave its components behind.)
 */
export function followHubComponents(
  settings: CircleSettings,
  endpoint: string,
  components: HubComponent[],
): HubComponentSync | undefined {
  const kept = hubEndpoint(settings);
  if (kept === undefined) return undefined;
  try {
    if (new URL(kept).origin !== new URL(endpoint).origin) return undefined;
  } catch {
    // An address written with variables: the entry is there, and it is followed as before
  }
  return syncHubComponents(settings, endpoint, components);
}

/**
 * Puts the Hub entry for `endpoint` into `settings` (as saveSettingsChange changes them), under HUB_SERVER in
 * `mcpServers`, and keeps the extension on. `components` is what the Hub lists, when that was read: the entries of
 * its components are brought in line with it (syncHubComponents), none at all for a Hub that lists none. Without it
 * they are left as they are, unless the entry now names another Hub, whose own the components of the one before are
 * not.
 */
export function addHub(
  settings: CircleSettings,
  endpoint: string,
  components?: HubComponent[],
): HubComponentSync | undefined {
  const before = hubEndpoint(settings);
  settings.mcpServers = {
    ...settings.mcpServers,
    [HUB_SERVER]: hubEntryFor(settings, endpoint),
  };
  settings.extensions = {
    ...settings.extensions,
    hub: { ...settings.extensions.hub, enabled: true },
  };
  let elsewhere = false;
  try {
    elsewhere =
      before !== undefined &&
      new URL(before).origin !== new URL(endpoint).origin;
  } catch {
    elsewhere = true;
  }
  return components !== undefined || elsewhere
    ? syncHubComponents(settings, endpoint, components ?? [])
    : undefined;
}

/** Takes the Hub entry out of `settings`, and with it the entries of its components. */
export function removeHub(settings: CircleSettings): void {
  const { [HUB_SERVER]: _hub, ...rest } = settings.mcpServers;
  settings.mcpServers = Object.fromEntries(
    Object.entries(rest).filter(
      ([name, entry]) => hubComponentId(name, entry) === undefined,
    ),
  );
}

/**
 * Gives a Hub entry written before the entry named its placeholders (by hand, or by Circle 1.16) the placeholders
 * addHub writes, while the Hub extension is on; a Hub entry that names its own is left as it is. True when it changed
 * `settings`.
 */
export function keepHubPlaceholders(settings: CircleSettings): boolean {
  if (settings.extensions.hub?.enabled !== true) return false;
  const hub = mcpServer(settings.mcpServers, HUB_SERVER);
  if (!hub || hub.placeholders !== undefined) return false;
  settings.mcpServers = {
    ...settings.mcpServers,
    [HUB_SERVER]: { ...hub, placeholders: { ...HUB_PLACEHOLDERS } },
  };
  return true;
}
