// His Circle's side of the passwords his bot may use. The named secrets he saved in his own Circle (the store /secrets fills) are
// sealed one by one with a key of its own, made here and kept in this Circle's home, and the sealed copies are kept on the Hub
// through his own routes (/api/bot/v1/member-secrets). The Hub sees the names and never a value; it never has the key either:
// the key goes with each call he makes to his bot, and the host that runs the bot holds it only while a request of his is queued
// or running (remote_bot_member_secrets.ts). Not sealed: the secrets of extensions, the credentials of models and providers (they
// are in other stores), and a secret the Hub's own connection takes its sign-in from.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { HUB_SERVER } from './hub_connection.js';
import { referencesIn } from './mcp_config.js';
import { buildMcpConnections, type McpBearerConnection } from './mcp_loader.js';
import {
  decodeMemberSecretKey,
  encodeMemberSecretKey,
  isSealedSecret,
  memberSecretKeyId,
  newMemberSecretKey,
  openMemberSecret,
  sealMemberSecret,
  type SealedSecret,
} from './member_secret_seal.js';
import { loadSecrets, secretsPath } from './secrets.js';
import { ensureHome, settingsPath } from './paths.js';
import {
  isRecord,
  loadSettings,
  readJson,
  writePrivateJson,
} from './settings.js';

/** The key's file in the Circle home. The name ends in .secrets.json, a credential file name: the model's file tools refuse it. */
export const MEMBER_SECRET_KEY_FILE = 'bot-secrets-key.secrets.json';
const KEY_FILE_SCHEMA = 'bot-member-secret-key@1';
export const MEMBER_SECRETS_PATH = '/api/bot/v1/member-secrets';
/** How long a poll waits after a try that failed before it tries again; a message he sends does not wait. */
export const SYNC_RETRY_MS = 30_000;

export const memberSecretKeyPath = (home: string): string =>
  join(home, MEMBER_SECRET_KEY_FILE);

/** The key this Circle seals with, or nothing when it has made none (or its file does not hold one). */
export function readMemberSecretKey(home: string): Buffer | undefined {
  try {
    const raw = readJson(memberSecretKeyPath(home));
    return isRecord(raw) && raw.schema === KEY_FILE_SCHEMA
      ? decodeMemberSecretKey(raw.key)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The key this Circle seals with; the first time, it is made and kept for good in a file only he can read. */
export function ensureMemberSecretKey(home: string): Buffer {
  const kept = readMemberSecretKey(home);
  if (kept) return kept;
  const key = newMemberSecretKey();
  writePrivateJson(memberSecretKeyPath(ensureHome(home)), {
    schema: KEY_FILE_SCHEMA,
    key: encodeMemberSecretKey(key),
  });
  return key;
}

/** The names the Hub's own connection takes its sign-in from: a token saved as a secret and named in its address or headers. */
function hubSignInNames(home: string): Set<string> {
  try {
    const hub = buildMcpConnections(
      loadSettings(home).mcpServers,
    ).connections.find((connection) => connection.name === HUB_SERVER);
    if (!hub) return new Set();
    return new Set(
      [hub.url ?? '', ...Object.values(hub.headers ?? {})]
        .flatMap((text) => referencesIn(text))
        .map((reference) => reference.replace(/^secret:/, '')),
    );
  } catch {
    return new Set();
  }
}

/** The secrets his bot may use: all he saved in this Circle, but the one that signs this Circle in to the Hub. */
export function sharedSecrets(home: string): Record<string, string> {
  const signIn = hubSignInNames(home);
  return Object.fromEntries(
    Object.entries(loadSecrets(home)).filter(([name]) => !signIn.has(name)),
  );
}

/**
 * One call to the Hub's member routes: the answer of a route that answered, an error for one that did not. The caller owns
 * the sign-in and its renewal, the address and the time a call may take.
 */
export type HubRequest = (
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<unknown>;

const stamp = (path: string): string => {
  try {
    const file = statSync(path);
    return `${file.mtimeMs}:${file.size}`;
  } catch {
    return '-';
  }
};

interface SyncState {
  /** What the store looked like when the copies were last made to match it. */
  synced?: string;
  failedAt?: number;
  running?: Promise<void>;
}
// What was done in this process, by Circle home and Hub: a window asks for a conversation every second, and each ask is not a sync
const states = new Map<string, SyncState>();

async function listCopies(request: HubRequest): Promise<SealedSecret[]> {
  const answer = await request('GET', MEMBER_SECRETS_PATH);
  const listed =
    isRecord(answer) && Array.isArray(answer.secrets) ? answer.secrets : [];
  return listed.filter(isSealedSecret);
}

/** Makes the copies on the Hub match the store: seals what is new or changed, removes the copies of what he deleted. */
async function matchCopies(
  home: string,
  request: HubRequest,
  now: () => number,
): Promise<void> {
  const store = sharedSecrets(home);
  const names = Object.keys(store);
  let key = readMemberSecretKey(home);
  // No key and nothing saved: there is nothing of this Circle's on the Hub to keep or to take away
  if (!key) {
    if (!names.length) return;
    key = ensureMemberSecretKey(home);
  }
  const kid = memberSecretKeyId(key);
  const copies = await listCopies(request);
  for (const name of names) {
    const value = store[name]!;
    const there = copies.find((copy) => copy.name === name);
    let current = false;
    if (there) {
      try {
        current = openMemberSecret(there, key) === value;
      } catch {
        current = false;
      }
    }
    if (current) continue;
    await request(
      'PUT',
      `${MEMBER_SECRETS_PATH}/${encodeURIComponent(name)}`,
      sealMemberSecret(name, value, key, new Date(now())),
    );
  }
  // Only the copies this Circle sealed are its to remove: another computer of his seals with a key of its own
  for (const copy of copies)
    if (copy.envelope.kid === kid && !Object.hasOwn(store, copy.name)) {
      try {
        await request(
          'DELETE',
          `${MEMBER_SECRETS_PATH}/${encodeURIComponent(copy.name)}`,
        );
      } catch (error) {
        // Already gone
        if ((error as { status?: unknown }).status !== 404) throw error;
      }
    }
}

export interface MemberSecretOptions {
  now?: () => number;
}

/**
 * Before a call to his bot: sees that the copies on the Hub are the ones of his store as it is now, and gives the key to send
 * with the call (nothing when this Circle has made none). The copies are made to match when the store changed since they last
 * did, and before each message he sends, so that what the bot is handed with it is what he saved. Not for `discover`: that is
 * how a window learns whether he has a bot at all, and nothing of his is sent for a member who has none. A try that fails costs
 * the call nothing: the call is made, and a poll does not try again for a while.
 */
export async function prepareMemberSecrets(
  port: Pick<McpBearerConnection, 'home' | 'server'>,
  action: string,
  request: HubRequest,
  options: MemberSecretOptions = {},
): Promise<string | undefined> {
  const home = port.home;
  if (home === undefined) return undefined;
  const now = options.now ?? Date.now;
  const id = JSON.stringify([home, port.server]);
  let state = states.get(id);
  if (!state) states.set(id, (state = {}));
  // What the copies are made from: the store, and the settings that say which of its secrets the Hub's own connection uses. The
  // key's file is not in it: it is made by the first try, and a message he sends makes sure of it whatever this says.
  const current = [stamp(secretsPath(home)), stamp(settingsPath(home))].join(
    '|',
  );
  const waiting =
    state.failedAt !== undefined && now() - state.failedAt < SYNC_RETRY_MS;
  // One try at a time: a call that comes while one is under way waits for it
  const attempt = (): Promise<void> => {
    if (!state.running) {
      const running = state;
      running.running = matchCopies(home, request, now)
        .then(
          () => {
            running.synced = current;
            delete running.failedAt;
          },
          () => {
            running.failedAt = now();
          },
        )
        .finally(() => {
          delete running.running;
        });
    }
    return state.running!;
  };
  if (
    action !== 'discover' &&
    (action === 'send' || (state.synced !== current && !waiting))
  ) {
    await attempt();
    // A try that was already under way began with the store as it was then: a message he sends is made after one that has seen it
    if (
      action === 'send' &&
      state.synced !== current &&
      state.failedAt === undefined
    )
      await attempt();
  }
  const key = readMemberSecretKey(home);
  return key ? encodeMemberSecretKey(key) : undefined;
}

/** Forgets what this process did for this home, so that the next call makes the copies match again. */
export function forgetMemberSecretSyncs(): void {
  states.clear();
}
