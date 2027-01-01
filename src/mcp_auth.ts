// The MCP authorization on Circle's side (OAuth 2.1 with PKCE, through the official MCP library's client). A server
// reached by URL that answers 401 with its resource metadata is authorized in the system browser; Circle keeps what
// that gave it, the client registration, the tokens and the port of its loopback redirect, per server in mcp-auth.json
// under the Circle home (0600). Nothing here belongs to one server: any server that follows the specification is
// authorized the same way. A server whose entry already sends a credential header is not authorized this way; its
// header is used.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import lockfile from 'proper-lockfile';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureHome } from './paths.js';
import { DEVICE_CODE_GRANT, deviceEndpoint } from './mcp_device.js';
import { abortable } from './watch.js';
import {
  discoverOAuthServerInfo,
  refreshAuthorization,
  type FetchLike,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
} from '@modelcontextprotocol/client';
import { OAuthTokensSchema } from '@modelcontextprotocol/core';
import {
  isRecord,
  readJson,
  writePrivateJson,
  withPrivateJsonLock,
} from './settings.js';
import { networkErrorReason } from './net.js';
import { tlsAwareFetch } from './tls_trust.js';

export const MCP_AUTH_FILE = 'mcp-auth.json';
/** How long Circle waits for the browser to come back from a server's authorization page. */
export const AUTHORIZATION_WAIT_MS = 10 * 60 * 1000;

export interface PluginLoginAccount {
  username: string;
  userId?: string;
  tokenId?: string;
  label?: string;
  authMode: 'plugin-login';
}

interface Kept {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  /** The loopback port the client was registered with: its redirect URI names it. */
  port?: number;
  /** Opaque authorization identity: refresh preserves it; a new sign-in replaces it. */
  grant_id?: string;
  expires_at?: number;
  direct_fingerprint?: string;
  direct_id?: string;
  login?: PluginLoginAccount;
}

export interface BearerChallenge {
  scheme?: string;
  error?: string;
  errorDescription?: string;
  scope?: string;
  resourceMetadataUrl?: string;
}

export function parseBearerChallenge(header: string | null): BearerChallenge {
  if (!header) return {};
  const fields: Record<string, string> = {};
  let matchedScheme: string | undefined;
  let currentScheme: string | undefined;
  let justStartedScheme = false;
  let index = 0;
  while (index < header.length) {
    while (
      index < header.length &&
      (header[index] === ',' || /\s/.test(header[index]!))
    ) {
      index++;
    }
    if (index >= header.length) break;
    const tokenMatch = /^([!#$%&'*+\-.^_`|~0-9A-Za-z/]+)/.exec(
      header.slice(index),
    );
    if (!tokenMatch) break;
    const token = tokenMatch[1]!;
    index += token.length;
    while (index < header.length && /[ \t]/.test(header[index]!)) index++;
    if (
      header[index] === '=' &&
      !(justStartedScheme && /^=+(?:\s*,|\s*$)/.test(header.slice(index)))
    ) {
      justStartedScheme = false;
      index++;
      while (index < header.length && /[ \t]/.test(header[index]!)) index++;
      let value = '';
      if (header[index] === '"') {
        index++;
        while (index < header.length && header[index] !== '"') {
          if (header[index] === '\\' && index + 1 < header.length) index++;
          value += header[index]!;
          index++;
        }
        if (header[index] !== '"') break;
        index++;
      } else {
        const start = index;
        while (
          index < header.length &&
          header[index] !== ',' &&
          !/\s/.test(header[index]!)
        ) {
          index++;
        }
        value = header.slice(start, index);
      }
      const key = token.toLowerCase();
      if (
        matchedScheme &&
        currentScheme === matchedScheme &&
        value &&
        !(key in fields)
      )
        fields[key] = value;
      while (index < header.length && /[ \t]/.test(header[index]!)) index++;
      if (index < header.length && header[index] !== ',') break;
      continue;
    }
    if (justStartedScheme && /^=*(?:\s*,|\s*$)/.test(header.slice(index))) {
      justStartedScheme = false;
      while (index < header.length && header[index] === '=') index++;
      while (index < header.length && /[ \t]/.test(header[index]!)) index++;
      if (index < header.length && header[index] !== ',') break;
      continue;
    }
    const lower = token.toLowerCase();
    if (matchedScheme) break;
    currentScheme = lower;
    if (lower === 'bearer' || lower === 'dpop') matchedScheme = lower;
    justStartedScheme = index < header.length && header[index] !== ',';
  }
  if (!matchedScheme) return {};
  return {
    scheme: matchedScheme,
    error: fields['error'],
    errorDescription: fields['error_description'],
    scope: fields['scope'],
    resourceMetadataUrl: fields['resource_metadata'],
  };
}

function isResourceChallengeTarget(
  rawUrl: string | URL,
  serverUrl: string,
  asMeta?: Record<string, unknown>,
): boolean {
  let parsed: URL;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, serverUrl);
  } catch {
    return false;
  }
  if (
    parsed.pathname.startsWith('/.well-known/') ||
    parsed.pathname.endsWith('/register')
  ) {
    return false;
  }
  const target = `${parsed.origin}${parsed.pathname}`;
  if (asMeta) {
    for (const key of [
      'authorization_endpoint',
      'token_endpoint',
      'registration_endpoint',
      'revocation_endpoint',
      'device_authorization_endpoint',
      'introspection_endpoint',
    ]) {
      const endpoint = asMeta[key];
      if (typeof endpoint !== 'string') continue;
      try {
        const parsedEndpoint = new URL(endpoint);
        if (`${parsedEndpoint.origin}${parsedEndpoint.pathname}` === target) {
          return false;
        }
      } catch {
        // Ignore invalid cached endpoint URL.
      }
    }
  }
  return true;
}

export function mergeScopes(
  ...parts: Array<string | readonly string[] | undefined>
): string | undefined {
  const unique = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    const items = typeof part === 'string' ? part.trim().split(/\s+/) : part;
    for (const item of items) {
      const trimmed = item.trim();
      if (trimmed) unique.add(trimmed);
    }
  }
  return unique.size > 0 ? [...unique].join(' ') : undefined;
}

export function selectAuthorizationScope(options: {
  challengeScope?: string;
  discovery?: OAuthDiscoveryState;
  requiredScope?: string;
}): string | undefined {
  const supported = options.discovery?.resourceMetadata?.scopes_supported;
  const base =
    options.challengeScope?.trim() ||
    (Array.isArray(supported) && supported.length > 0
      ? supported.join(' ')
      : undefined);
  return mergeScopes(base, options.requiredScope);
}

export const mcpAuthPath = (home: string): string => join(home, MCP_AUTH_FILE);

function loadAll(home: string): Record<string, Kept> {
  let raw: unknown;
  try {
    raw = readJson(mcpAuthPath(home));
  } catch {
    return {};
  }
  return isRecord(raw) && isRecord(raw.servers)
    ? (raw.servers as Record<string, Kept>)
    : {};
}

function change(
  home: string,
  server: string,
  next: (kept: Kept) => Kept,
): void {
  ensureHome(home);
  withPrivateJsonLock(mcpAuthPath(home), () => {
    const all = loadAll(home);
    const value = next(all[server] ?? {});
    if (Object.values(value).every((part) => part === undefined))
      delete all[server];
    else all[server] = value;
    writePrivateJson(mcpAuthPath(home), { servers: all });
  });
}

/** What Circle keeps for a server, read fresh: another Circle may have signed in meanwhile. */
export const keptFor = (home: string, server: string): Kept =>
  loadAll(home)[server] ?? {};

export function pluginLoginAccount(
  home: string,
  server: string,
): PluginLoginAccount | undefined {
  const login = keptFor(home, server).login;
  return login?.authMode === 'plugin-login' && login.username
    ? login
    : undefined;
}

export function savePluginLoginTokens(
  home: string,
  server: string,
  session: {
    token: string;
    username: string;
    userId?: string;
    tokenId?: string;
    expiresAt?: string;
    label?: string;
  },
): void {
  const parsedExpires = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
  const expiresAt = Number.isFinite(parsedExpires) ? parsedExpires : undefined;
  const expiresIn =
    expiresAt !== undefined
      ? Math.max(1, Math.floor((expiresAt - Date.now()) / 1000))
      : undefined;
  const tokens: OAuthTokens = {
    access_token: session.token,
    token_type: 'Bearer',
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
  };
  change(home, server, (kept) => ({
    ...kept,
    tokens,
    grant_id: randomUUID(),
    expires_at: expiresAt,
    login: {
      username: session.username,
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.tokenId ? { tokenId: session.tokenId } : {}),
      ...(session.label ? { label: session.label } : {}),
      authMode: 'plugin-login',
    },
  }));
}

export function clearPluginLoginTokens(
  home: string,
  server: string,
): PluginLoginAccount | undefined {
  let preserved: PluginLoginAccount | undefined;
  change(home, server, (kept) => {
    preserved =
      kept.login?.authMode === 'plugin-login' && kept.login.username
        ? kept.login
        : undefined;
    if (!kept.tokens && !kept.grant_id && !kept.expires_at) return kept;
    return {
      ...kept,
      tokens: undefined,
      grant_id: undefined,
      expires_at: undefined,
    };
  });
  return preserved;
}

/** Forgets a server's authorization: the next connection signs in again. */
export function forgetAuthorization(home: string, server: string): void {
  change(home, server, () => ({}));
}

/** Whether a token can be sent to an address and stays between the two: https, or http on this computer. */
function keepsTokens(endpoint: URL): boolean {
  return (
    !endpoint.username &&
    !endpoint.password &&
    (endpoint.protocol === 'https:' ||
      (endpoint.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))
  );
}

/**
 * Signs out of a server: its tokens are revoked at the revocation endpoint its metadata names (RFC 7009), then its
 * authorization is forgotten. A sign-in that was kept without that metadata, as one by user name and password is, has it
 * read from the server first (RFC 9728, RFC 8414). The tokens of a server reached by https are not sent without it, and
 * that of a password goes to the server's own origin only. A revocation that fails or that the server does not offer still
 * forgets it here. The answer is true when the server took every revocation, why it did not otherwise, and false when no
 * sign-in was kept.
 */
export async function revokeAuthorization(
  home: string,
  server: string,
  fetcher: FetchLike = tlsAwareFetch({ home }) as FetchLike,
): Promise<boolean | string> {
  const kept = keptFor(home, server);
  const tokens = [
    ['refresh_token', kept.tokens?.refresh_token],
    ['access_token', kept.tokens?.access_token],
  ].filter((pair): pair is [string, string] => Boolean(pair[1]));
  let unconfirmed: string | undefined;
  if (tokens.length)
    try {
      const signal = AbortSignal.timeout(10_000);
      let answered = 'no answer';
      const named = (metadata: unknown): unknown =>
        (metadata as Record<string, unknown> | undefined)?.revocation_endpoint;
      let endpoint = named(kept.discovery?.authorizationServerMetadata);
      if (typeof endpoint !== 'string') {
        const { authorizationServerMetadata: read } = await abortable(
          discoverOAuthServerInfo(server, {
            fetchFn: async (url, init) => {
              const response = await fetcher(url, { ...init, signal });
              answered = `HTTP ${response.status}`;
              return response;
            },
          }),
          signal,
        );
        if (!read)
          throw new Error(`its OAuth metadata could not be read: ${answered}`);
        endpoint = named(read);
      }
      if (typeof endpoint !== 'string')
        throw new Error('its OAuth metadata names no revocation endpoint');
      const own = new URL(server);
      const target = new URL(endpoint);
      if (own.protocol === 'https:' && !keepsTokens(target))
        throw new Error(
          `its revocation endpoint is not reached by https: ${target.origin}; nothing was sent`,
        );
      if (
        kept.login?.authMode === 'plugin-login' &&
        target.origin !== own.origin
      )
        throw new Error(
          `its revocation endpoint is on another origin: ${target.origin}; nothing was sent`,
        );
      for (const [hint, token] of tokens) {
        const response = await fetcher(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token,
            token_type_hint: hint,
            ...(kept.client?.client_id
              ? { client_id: kept.client.client_id }
              : {}),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        }).catch(networkErrorReason);
        if (typeof response === 'string') unconfirmed ??= response;
        else if (!response.ok) unconfirmed ??= `HTTP ${response.status}`;
      }
    } catch (error) {
      unconfirmed = networkErrorReason(error);
    }
  forgetAuthorization(home, server);
  return tokens.length > 0 && (unconfirmed ?? true);
}

function listenable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * The loopback port of a server's redirect: the one its client was registered with while it can still be listened
 * on, else a new one, and then the registration is dropped, since a server may hold its client to the exact address.
 */
export async function redirectPort(
  home: string,
  server: string,
): Promise<number> {
  const kept = keptFor(home, server).port;
  if (kept && (await listenable(kept))) return kept;
  const port = await freePort();
  change(home, server, (current) => ({
    ...current,
    port,
    client: undefined,
  }));
  return port;
}

/** Circle as an OAuth client of one MCP server, for the SDK's transports. */
export class McpAuthProvider implements OAuthClientProvider {
  /** The authorization page the SDK asked to open, when it asked. */
  authorizationUrl: URL | undefined;
  #verifier = '';
  #state = '';
  #observedGrant?: string;
  #observedAccess?: string;
  #refreshGrant?: string;
  #refreshFailed = false;
  #challengeScope?: string;
  #insufficientScope?: BearerChallenge;
  #requiredScope?: string;
  #unauthorized = false;
  constructor(
    readonly home: string,
    readonly server: string,
    readonly port: number,
    requiredScope?: string,
  ) {
    this.#requiredScope = requiredScope;
  }
  takeUnauthorized(): boolean {
    const unauthorized = this.#unauthorized;
    this.#unauthorized = false;
    return unauthorized;
  }
  authorizationScope(): string | undefined {
    return (
      selectAuthorizationScope({
        challengeScope: this.#challengeScope,
        discovery: this.discoveryState(),
        requiredScope: this.#requiredScope,
      }) ??
      (this.authorizationUrl?.searchParams.get('scope') || undefined)
    );
  }
  takeInsufficientScope(): BearerChallenge | undefined {
    const challenge = this.#insufficientScope;
    this.#insufficientScope = undefined;
    return challenge;
  }
  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`;
  }
  get clientMetadata(): OAuthClientMetadata {
    const host = (hostname().split('.')[0] ?? '').slice(0, 60);
    // The SDK keeps the server's metadata before it registers: the device code is asked for only where it is offered
    const device = deviceEndpoint(keptFor(this.home, this.server).discovery)
      ? [DEVICE_CODE_GRANT]
      : [];
    return {
      client_name: host ? `Circle on ${host}` : 'Circle',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token', ...device],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state(): string {
    this.#state = randomBytes(24).toString('base64url');
    return this.#state;
  }
  /** The state the redirect must bring back. */
  get expectedState(): string {
    return this.#state;
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return keptFor(this.home, this.server).client;
  }
  saveClientInformation(client: OAuthClientInformationMixed): void {
    change(this.home, this.server, (kept) => ({ ...kept, client }));
  }
  tokens(): OAuthTokens | undefined {
    const kept = oauthMcpGrant(this.home, this.server);
    this.#observedAccess = kept.tokens?.access_token;
    this.#observedGrant = kept.grant_id;
    return kept.tokens;
  }
  saveTokens(tokens: OAuthTokens): void {
    if (this.#refreshGrant) {
      change(this.home, this.server, (kept) => {
        if (
          kept.grant_id !== this.#refreshGrant ||
          kept.tokens?.access_token !== tokens.access_token
        )
          throw new McpLoginRequired();
        return { ...kept, tokens };
      });
      return;
    }
    const interactive = !!this.authorizationUrl;
    this.authorizationUrl = undefined;
    if (interactive) {
      this.#challengeScope = undefined;
      this.#insufficientScope = undefined;
      this.#requiredScope = undefined;
    }
    change(this.home, this.server, (kept) => {
      const sameToken =
        !interactive && kept.tokens?.access_token === tokens.access_token;
      const computedExpiry =
        tokens.expires_in === undefined
          ? undefined
          : Date.now() + tokens.expires_in * 1000;
      return {
        ...kept,
        tokens,
        login: sameToken ? kept.login : undefined,
        grant_id: sameToken ? (kept.grant_id ?? randomUUID()) : randomUUID(),
        expires_at: computedExpiry,
      };
    });
  }
  redirectToAuthorization(url: URL): void {
    if (this.#refreshFailed) throw new McpLoginRequired();
    this.#refreshGrant = undefined;
    const kept = keptFor(this.home, this.server);
    if (kept.login?.authMode === 'plugin-login' && kept.login.username) {
      this.#unauthorized = true;
      this.authorizationUrl = undefined;
      throw new McpLoginRequired();
    }
    const selected = mergeScopes(
      url.searchParams.get('scope') ||
        selectAuthorizationScope({
          challengeScope: this.#challengeScope,
          discovery: kept.discovery,
        }),
      this.#requiredScope,
    );
    if (selected) url.searchParams.set('scope', selected);
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.#verifier = verifier;
  }
  codeVerifier(): string {
    if (!this.#verifier) throw new Error('no sign-in is under way');
    return this.#verifier;
  }
  invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): void {
    if (scope === 'verifier') {
      this.#verifier = '';
      return;
    }
    if (scope === 'all') {
      this.#challengeScope = undefined;
      this.#insufficientScope = undefined;
      this.#requiredScope = undefined;
    }
    change(this.home, this.server, (kept) => ({
      ...kept,
      ...(scope === 'all' || scope === 'client' ? { client: undefined } : {}),
      ...(scope === 'all' || scope === 'tokens'
        ? { tokens: undefined, grant_id: undefined, expires_at: undefined }
        : {}),
      ...(scope === 'all' || scope === 'discovery'
        ? { discovery: undefined }
        : {}),
    }));
  }
  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    change(this.home, this.server, (kept) => ({ ...kept, discovery }));
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return keptFor(this.home, this.server).discovery;
  }
  /**
   * The registration the MCP library sends, asking for the device code too where the server's metadata offers it: the
   * library reads the client's metadata before it discovers the server, and saves what it found before it registers,
   * so only here is it known whether to ask. Nothing for any other request.
   */
  private registration(
    url: string | URL,
    init: RequestInit | undefined,
  ): RequestInit | undefined {
    if (init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string')
      return undefined;
    const discovery = keptFor(this.home, this.server).discovery;
    if (!deviceEndpoint(discovery)) return undefined;
    const endpoint =
      discovery?.authorizationServerMetadata?.registration_endpoint ??
      (discovery?.authorizationServerUrl
        ? new URL('/register', discovery.authorizationServerUrl).href
        : undefined);
    if (!endpoint || new URL(String(url)).href !== new URL(endpoint).href)
      return undefined;
    let body: unknown;
    try {
      body = JSON.parse(init.body);
    } catch {
      return undefined;
    }
    if (
      !isRecord(body) ||
      !Array.isArray(body.grant_types) ||
      body.grant_types.includes(DEVICE_CODE_GRANT)
    )
      return undefined;
    return {
      ...init,
      body: JSON.stringify({
        ...body,
        grant_types: [...body.grant_types, DEVICE_CODE_GRANT],
      }),
    };
  }
  /** SDK transports and the background client share this single refresh boundary. */
  authorizedFetch(
    fetcher: FetchLike = tlsAwareFetch({ home: this.home }) as FetchLike,
    lifetime?: AbortSignal,
  ): FetchLike {
    return async (url, init) => {
      const registration = this.registration(url, init);
      if (registration) return fetcher(url, registration);
      const form =
        init?.body instanceof URLSearchParams
          ? init.body
          : typeof init?.body === 'string'
            ? new URLSearchParams(init.body)
            : null;
      if (
        init?.method?.toUpperCase() !== 'POST' ||
        form?.get('grant_type') !== 'refresh_token'
      ) {
        const isCodeExchange =
          init?.method?.toUpperCase() === 'POST' &&
          form?.get('grant_type') === 'authorization_code';
        const response = await fetcher(url, init);
        const asMeta = keptFor(this.home, this.server).discovery
          ?.authorizationServerMetadata as Record<string, unknown> | undefined;
        if (
          !isCodeExchange &&
          isResourceChallengeTarget(url, this.server, asMeta)
        ) {
          if (response.status === 401) {
            this.#unauthorized = true;
            const kept = keptFor(this.home, this.server);
            if (
              kept.login?.authMode === 'plugin-login' &&
              kept.login.username
            ) {
              throw new McpLoginRequired();
            }
            const challenge = parseBearerChallenge(
              response.headers.get('www-authenticate'),
            );
            if (challenge.scope) this.#challengeScope = challenge.scope;
          } else if (response.status === 403) {
            const challenge = parseBearerChallenge(
              response.headers.get('www-authenticate'),
            );
            if (challenge.error === 'insufficient_scope') {
              this.#insufficientScope = challenge;
            }
          } else if (response.ok) {
            this.#unauthorized = false;
          }
        }
        return response;
      }
      const state = keptFor(this.home, this.server),
        endpoint =
          state.discovery?.authorizationServerMetadata?.token_endpoint ??
          (state.discovery?.authorizationServerUrl
            ? new URL('/token', state.discovery.authorizationServerUrl).href
            : undefined);
      if (
        !endpoint ||
        String(new URL(String(url))) !== String(new URL(endpoint))
      )
        throw new McpLoginRequired();
      const observed = this.#observedGrant ?? state.grant_id;
      let token: OAuthTokens;
      try {
        token = await sharedRefresh(
          this.home,
          this.server,
          observed,
          this.#observedAccess ?? state.tokens?.access_token,
          form.get('refresh_token')!,
          async (current, active) => {
            const body = new URLSearchParams(form);
            body.set('refresh_token', current.refresh_token!);
            const response = await fetcher(url, {
              ...init,
              body,
              redirect: 'error',
              signal: active,
            });
            if (!response.ok) throw new McpLoginRequired();
            const tokens = OAuthTokensSchema.parse(await response.json());
            return {
              ...current,
              ...tokens,
              refresh_token: tokens.refresh_token ?? current.refresh_token,
            };
          },
          lifetime && init?.signal
            ? AbortSignal.any([lifetime, init.signal])
            : (lifetime ?? init?.signal ?? undefined),
        );
      } catch (error) {
        this.#refreshFailed = true;
        throw new McpLoginRequired();
      }
      // The SDK still validates the response and stores its issuer stamp. Never return our private bookkeeping.
      this.#refreshGrant = observed;
      const { issuer: ignored, ...wire } = token;
      return new Response(JSON.stringify(wire), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
      });
    };
  }
  async backgroundToken(
    signal: AbortSignal,
    rejected?: string,
  ): Promise<string> {
    signal.throwIfAborted();
    let kept = keptFor(this.home, this.server);
    if (
      !kept.tokens ||
      !kept.grant_id ||
      kept.tokens.token_type.toLowerCase() !== 'bearer'
    )
      throw new McpLoginRequired();
    if (rejected && kept.tokens.access_token !== rejected)
      return kept.tokens.access_token;
    if (
      !rejected &&
      (kept.expires_at === undefined || kept.expires_at > Date.now() + 30000)
    )
      return kept.tokens.access_token;
    const discovery = kept.discovery,
      client = kept.client,
      issuer = discovery?.authorizationServerUrl;
    if (
      !discovery ||
      !client ||
      !issuer ||
      !kept.tokens.refresh_token ||
      (kept.tokens.issuer && kept.tokens.issuer !== issuer)
    )
      throw new McpLoginRequired();
    const resource = new URL(
      discovery.resourceMetadata?.resource ?? this.server,
    );
    if (resource.origin !== new URL(this.server).origin)
      throw new McpLoginRequired();
    const endpoint = new URL(
      discovery.authorizationServerMetadata?.token_endpoint ?? '/token',
      issuer,
    );
    if (!keepsTokens(endpoint)) throw new McpLoginRequired();
    this.#observedGrant = kept.grant_id;
    this.#observedAccess = kept.tokens.access_token;
    const tokens = await refreshAuthorization(issuer, {
      metadata: discovery.authorizationServerMetadata,
      clientInformation: client,
      refreshToken: kept.tokens.refresh_token,
      resource,
      fetchFn: this.authorizedFetch(
        tlsAwareFetch({ home: this.home }) as FetchLike,
        signal,
      ),
    });
    signal.throwIfAborted();
    kept = keptFor(this.home, this.server);
    if (!kept.tokens || kept.tokens.access_token !== tokens.access_token)
      throw new McpLoginRequired();
    return tokens.access_token;
  }
}

export class McpLoginRequired extends Error {
  constructor() {
    super('MCP sign-in is required');
  }
}
interface RefreshFlight {
  promise: Promise<OAuthTokens>;
  controller: AbortController;
  users: Set<symbol>;
  settled: boolean;
}
const refreshes = new Map<string, RefreshFlight>();
async function sharedRefresh(
  home: string,
  server: string,
  grant: string | undefined,
  access: string | undefined,
  refresh: string,
  exchange: (current: OAuthTokens, signal: AbortSignal) => Promise<OAuthTokens>,
  signal?: AbortSignal,
): Promise<OAuthTokens> {
  signal?.throwIfAborted();
  const key =
    join(
      realpathSync(ensureHome(home)),
      createHash('sha256').update(server).digest('hex'),
    ) +
    ':' +
    grant;
  let flight = refreshes.get(key);
  if (!flight) {
    const controller = new AbortController(),
      active = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const promise = (async () => {
      const path = join(
        realpathSync(home),
        'mcp-refresh-' + createHash('sha256').update(server).digest('hex'),
      );
      let release: (() => Promise<void>) | undefined;
      while (!release) {
        active.throwIfAborted();
        try {
          release = await lockfile.lock(path, {
            realpath: false,
            stale: 30000,
            update: 5000,
            onCompromised: () => controller.abort(new McpLoginRequired()),
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ELOCKED')
            throw new McpLoginRequired();
          await delay(25, undefined, { signal: active });
        }
      }
      try {
        active.throwIfAborted();
        const kept = keptFor(home, server);
        if (!grant || kept.grant_id !== grant || !kept.tokens?.refresh_token)
          throw new McpLoginRequired();
        if (
          kept.tokens.access_token !== access ||
          kept.tokens.refresh_token !== refresh
        )
          return kept.tokens;
        const before = kept.tokens.access_token,
          tokens = await exchange(kept.tokens, active);
        active.throwIfAborted();
        change(home, server, (current) => {
          if (
            current.grant_id !== grant ||
            current.tokens?.access_token !== before
          )
            throw new McpLoginRequired();
          return {
            ...current,
            tokens,
            expires_at:
              tokens.expires_in === undefined
                ? undefined
                : Date.now() + tokens.expires_in * 1000,
          };
        });
        return tokens;
      } finally {
        await release();
      }
    })();
    flight = { promise, controller, users: new Set(), settled: false };
    refreshes.set(key, flight);
    const current = flight;
    void promise
      .finally(() => {
        current.settled = true;
        if (refreshes.get(key) === current) refreshes.delete(key);
      })
      .catch(() => {});
  }
  const user = Symbol();
  flight.users.add(user);
  try {
    const tokens = await (signal
      ? abortable(flight.promise, signal)
      : flight.promise);
    if (keptFor(home, server).grant_id !== grant) throw new McpLoginRequired();
    return tokens;
  } finally {
    flight.users.delete(user);
    if (!flight.users.size && !flight.settled)
      flight.controller.abort(Error('MCP refresh has no remaining callers'));
  }
}
/** Upgrade legacy saved grants without guessing an account from a token value. */
export function oauthMcpGrant(home: string, server: string): Kept {
  let kept = keptFor(home, server);
  if (kept.tokens && !kept.grant_id) {
    change(home, server, (current) => ({
      ...current,
      ...(current.tokens && !current.grant_id
        ? { grant_id: randomUUID() }
        : {}),
    }));
    kept = keptFor(home, server);
  }
  return kept;
}
export function currentDirectMcpGrant(
  home: string,
  server: string,
  bearer: string,
): string | undefined {
  const kept = keptFor(home, server);
  return kept.direct_fingerprint ===
    createHash('sha256').update(bearer).digest('hex')
    ? kept.direct_id
    : undefined;
}
/** Direct Bearer replacement changes the opaque binding; token fingerprints stay only in the private auth file. */
export function directMcpGrant(
  home: string,
  server: string,
  bearer: string,
): string {
  let id = '';
  change(home, server, (kept) => {
    const fingerprint = createHash('sha256').update(bearer).digest('hex');
    id =
      kept.direct_fingerprint === fingerprint && kept.direct_id
        ? kept.direct_id
        : randomUUID();
    return { ...kept, direct_fingerprint: fingerprint, direct_id: id };
  });
  return id;
}

const page = (text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>Circle</title><p>${text}</p>\n`;

/**
 * Listens on the loopback port for the browser's redirect: `ready` once listening, `code` the code it brings, after
 * checking that it brings back the state of this sign-in, and `callback` all it brings with it, such as the `iss` the
 * code is checked against (RFC 9207). A refusal (`error`) with that state ends the wait; anything else gets a page
 * and is ignored. The wait ends after `waitMs`, or when `signal` aborts.
 */
export function startRedirect(
  port: number,
  state: () => string,
  signal: AbortSignal,
  waitMs = AUTHORIZATION_WAIT_MS,
): {
  ready: Promise<void>;
  code: Promise<string>;
  callback: Promise<URLSearchParams>;
} {
  let listening!: () => void;
  const ready = new Promise<void>((resolve) => (listening = resolve));
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    let done = false;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
      }
      const ours = state() !== '' && url.searchParams.get('state') === state();
      const given = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const answer = (status: number, text: string) =>
        response
          .writeHead(status, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            // A kept-alive connection would take the browser's next sign-in to this listener after it closed
            connection: 'close',
          })
          .end(page(text));
      if (ours && given) {
        answer(200, 'Circle is signed in. You can close this window.');
        finish(() => resolve(url.searchParams));
      } else if (ours && error) {
        answer(
          200,
          'The sign-in was not completed. You can close this window.',
        );
        finish(() =>
          reject(
            new Error(
              `the server refused the sign-in (${/^[a-z_]{1,40}$/.test(error) ? error : 'error'})`,
            ),
          ),
        );
      } else {
        answer(400, 'This is not the sign-in Circle is waiting for.');
      }
    });
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new Error('the sign-in was not completed in time')),
        ),
      waitMs,
    );
    const abort = () =>
      finish(() => reject(new Error('the sign-in was cancelled')));
    // The answer to the browser goes out first (it closes its connection); every other connection ends with the wait
    function finish(then: () => void): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      server.close();
      server.closeIdleConnections();
      listening();
      then();
    }
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    server.once('error', (error) => finish(() => reject(error)));
    server.listen(port, '127.0.0.1', () => listening());
  });
  const code = callback.then((params) => params.get('code')!);
  // Read by whichever of the two its caller waits on
  code.catch(() => {});
  return { ready, code, callback };
}
