import type {
  BotApprovalMode,
  BotCallContext,
  ChatFile,
} from './remote_bot_protocol.js';
import { decodeMemberSecretKey, isSealedSecret } from './member_secret_seal.js';
import { createServer, type ServerResponse } from 'node:http';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { confinementStatus } from './confinement.js';
import { connectionModels } from './connection_models.js';
import { PROVIDER_PRESETS, providerPreset } from './providers.js';
import { OPENCODE_PROTOCOL } from './protocols.js';
import {
  BotError,
  RemoteBot,
  remoteCompletion,
  type ChatRoute,
  type ChatOperation,
  type RemoteModel,
} from './remote_bot.js';
import { buildVersion } from './build_info.js';
import { validVersion, VERSION } from './version.js';

const RECEIPT_STATES = new Set([
  'sent',
  'unknown',
  'refused',
  'issued',
  'target_rejected',
  'not_dispatched',
]);

function majorMinor(version: string): string {
  const base = version.split('+')[0]!.split('-')[0]!;
  const [major, minor] = base.split('.');
  return `${major}.${minor}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The sealed copies of one member's saved secrets a frame may bring: far more than anyone saves, and a frame is bounded anyway. */
const MAX_MEMBER_SECRETS = 1024;

/**
 * What a frame of the Hub says of the member it is for: his own workspace (an absolute path), how many requests may run
 * at once, the credential that stands for him on the Hub's own tools with the address it is good for, and the passwords he
 * saved in his own Circle: the copies the Hub keeps of them, sealed, and the key his Circle sealed them with when the call
 * is one of his own Circle's. A field that is there and wrong refuses the frame (what is wrong with a key is not said); a
 * field that is not there says nothing.
 */
export function frameContext(frame: {
  workspace?: unknown;
  limits?: unknown;
  mcpDelegation?: unknown;
  memberSecrets?: unknown;
  memberSecretKey?: unknown;
}): BotCallContext | undefined {
  const context: BotCallContext = {};
  if (frame.workspace !== undefined) {
    if (typeof frame.workspace !== 'string' || !isAbsolute(frame.workspace))
      throw new BotError(400, 'invalid_request', 'invalid workspace');
    context.workspace = frame.workspace;
  }
  if (frame.limits !== undefined) {
    const limit = isRecord(frame.limits)
      ? frame.limits.concurrencyLimit
      : Number.NaN;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
      throw new BotError(400, 'invalid_request', 'invalid limits');
    context.concurrencyLimit = limit;
  }
  if (frame.mcpDelegation !== undefined) {
    const delegation = frame.mcpDelegation;
    if (
      !isRecord(delegation) ||
      typeof delegation.token !== 'string' ||
      !delegation.token ||
      (delegation.url !== undefined && typeof delegation.url !== 'string') ||
      (delegation.certificateSha256 !== undefined &&
        typeof delegation.certificateSha256 !== 'string')
    )
      throw new BotError(400, 'invalid_request', 'invalid mcp delegation');
    context.hub = {
      token: delegation.token,
      ...(delegation.url !== undefined ? { url: delegation.url } : {}),
      ...(delegation.certificateSha256 !== undefined
        ? { certificateSha256: delegation.certificateSha256 }
        : {}),
    };
  }
  if (frame.memberSecrets !== undefined) {
    if (
      !Array.isArray(frame.memberSecrets) ||
      frame.memberSecrets.length > MAX_MEMBER_SECRETS ||
      !frame.memberSecrets.every(isSealedSecret)
    )
      throw new BotError(400, 'invalid_request', 'invalid member secrets');
    context.memberSecrets = frame.memberSecrets;
  }
  if (frame.memberSecretKey !== undefined) {
    const key = decodeMemberSecretKey(frame.memberSecretKey);
    if (!key)
      throw new BotError(400, 'invalid_request', 'invalid member secret key');
    context.memberSecretKey = key;
  }
  return Object.keys(context).length ? context : undefined;
}

/**
 * The approval mode the Hub tells with a message of the chat platform, and the conversation it keeps that mode for when
 * it names one. A mode that is there and wrong refuses the frame; a conversation named with no mode says nothing.
 */
export function keptMode(op: {
  mode?: unknown;
  modeConversation?: unknown;
}): { mode: BotApprovalMode; conversation?: string } | undefined {
  if (op.mode === undefined) return undefined;
  if (op.mode !== 'auto' && op.mode !== 'manual')
    throw new BotError(400, 'invalid_request', 'invalid approval mode');
  if (
    op.modeConversation !== undefined &&
    (typeof op.modeConversation !== 'string' || !op.modeConversation)
  )
    throw new BotError(400, 'invalid_request', 'invalid mode conversation');
  return {
    mode: op.mode,
    ...(op.modeConversation !== undefined
      ? { conversation: op.modeConversation }
      : {}),
  };
}

/** What the Hub names itself in a frame that is its own and not a member's. */
const HUB_OWNER = '_hub';

/**
 * The token of a renewal: the Hub gives a member's credential again, with no call of his, and the frame brings the token and
 * nothing else. The address it is used at is what his last call brought and the host kept, so a renewal that names one, or a
 * certificate, is refused: it could not otherwise be told from a frame that moves the credential somewhere new.
 */
export function renewalToken(delegation: unknown): string {
  if (
    !isRecord(delegation) ||
    typeof delegation.token !== 'string' ||
    !delegation.token ||
    Object.keys(delegation).some((key) => key !== 'token')
  )
    throw new BotError(
      400,
      'invalid_request',
      'a renewal carries a token and nothing else',
    );
  return delegation.token;
}

/**
 * The model services the host has presets for, as the Hub's console lists them for its model form: which protocol each speaks, the
 * address it is reached at, and whether the person has to give the address (a service of their own, or one whose address belongs to
 * their account). A service that signs in (a ChatGPT plan) has no key to enter, and is not offered; nor is OpenCode, whose own
 * model list a bot does not keep yet.
 */
export function providerList(): Array<{
  id: string;
  name: string;
  protocol: string | null;
  base_url: string;
  needs_url: boolean;
  source: 'endpoint' | 'preset';
}> {
  return PROVIDER_PRESETS.flatMap((item) =>
    item.source === 'signin' || item.protocol === OPENCODE_PROTOCOL
      ? []
      : [
          {
            id: item.id,
            name: item.name,
            protocol: item.protocol ?? null,
            base_url: item.baseUrl,
            needs_url: item.id === 'custom' || !item.baseUrl,
            source: item.source,
          },
        ],
  );
}

/**
 * What a model service offers to a key, as Circle's own setup finds it: the preset's list for a service that publishes none, else
 * what the service answers to a request for its models (at most ten seconds for each request the probe makes). A service that does not
 * answer, or answers with what is no list, is an answer: status `failed`, with what the probe saw. What is wrong with the request
 * itself (a field missing or not a string, a provider the host does not know, an address that is none, an empty key) is a bad request.
 * The key is never in what is answered.
 */
export async function providerModels(op: {
  provider?: unknown;
  base_url?: unknown;
  key?: unknown;
}): Promise<{
  protocol: string;
  base_url: string;
  models: string[];
  status: string;
  inferred: boolean;
  detail: string;
}> {
  const bad = (message: string) =>
    new BotError(400, 'invalid_request', message);
  if (typeof op.provider !== 'string' || !op.provider)
    throw bad('missing provider');
  if (op.base_url !== undefined && typeof op.base_url !== 'string')
    throw bad('invalid base_url');
  if (typeof op.key !== 'string' || !op.key) throw bad('missing API key');
  const key = op.key;
  const mask = (text: string) =>
    key.length >= 4 ? text.replaceAll(key, '***') : text;
  let found;
  try {
    const preset = providerPreset(op.provider);
    if (preset.source === 'signin')
      throw new Error('this provider signs in and takes no key');
    if (preset.protocol === OPENCODE_PROTOCOL)
      throw new Error('a bot cannot use this provider yet');
    found = await connectionModels(
      op.base_url || preset.baseUrl,
      key,
      op.provider,
    );
  } catch (error) {
    throw bad(mask(error instanceof Error ? error.message : 'invalid request'));
  }
  return {
    protocol: found.protocol,
    base_url: found.base_url,
    models: found.models,
    status: found.status,
    inferred: found.inferred,
    detail: mask(found.detail),
  };
}

function answer(response: ServerResponse, status: number, body: unknown) {
  response
    .writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    })
    .end(JSON.stringify(body));
}

function maxUnixSocketPathBytes(platform = process.platform): number {
  return platform === 'darwin' ? 103 : 107;
}

export async function serveRemoteBot(directory: string) {
  if (process.platform === 'win32' || !isAbsolute(directory))
    throw new Error('private absolute socket directory required');
  await mkdir(directory, { mode: 0o700, recursive: true });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error('private socket directory required');
  const socket = join(directory, 'host.sock');
  const maxSocketBytes = maxUnixSocketPathBytes();
  const socketBytes = Buffer.byteLength(socket, 'utf8');
  if (socketBytes > maxSocketBytes) {
    throw new Error(
      `unix socket path too long (${socketBytes} bytes, max ${maxSocketBytes}): ${socket}`,
    );
  }
  const release = await lockfile.lock(directory, {
    lockfilePath: join(directory, 'host.lock'),
    retries: 0,
  });
  let bot: RemoteBot | undefined;
  try {
    const previous = await lstat(socket).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      },
    );
    if (previous) {
      if (!previous.isSocket()) throw new Error('socket path occupied');
      await unlink(socket);
    }
    // The host that circle remote-bot starts is the whole host: the member's bot works in his own workspace as the Hub
    // names it, as Circle does on his computer, under the limit the Hub gives, and reaches the Hub as him. What a frame
    // brings decides each of those; nothing is switched on by an option.
    bot = new RemoteBot(directory, undefined, { workspaceRuntime: true });
    const host = bot;
    const server = createServer(
      { requestTimeout: 15000 },
      async (request, response) => {
        if (request.url !== '/chat' || request.method !== 'POST') {
          request.resume();
          return answer(response, 404, {});
        }
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 128 * 1024)
              throw new BotError(
                413,
                'invalid_request',
                'request payload too large',
              );
            chunks.push(chunk);
          }
          const frame = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            owner?: string;
            op?:
              | ChatOperation
              | { action: 'configure' }
              | { action: 'disable' }
              | { action: 'test' }
              | { action: 'working' }
              | { action: 'providers' }
              | {
                  action: 'models';
                  provider?: unknown;
                  base_url?: unknown;
                  key?: unknown;
                }
              | { action: 'renew' }
              | { action: 'claim'; issuer: string }
              | {
                  action: 'receipt';
                  receipt: string;
                  state:
                    | 'sent'
                    | 'unknown'
                    | 'refused'
                    | 'issued'
                    | 'target_rejected'
                    | 'not_dispatched';
                }
              | {
                  action: 'inbound';
                  request: string;
                  text: string;
                  files?: ChatFile[];
                  mode?: unknown;
                  modeConversation?: unknown;
                };
            route?: ChatRoute;
            config?: RemoteModel | null;
            configVersion?: number;
            version?: string;
            workspace?: unknown;
            limits?: unknown;
            mcpDelegation?: unknown;
            memberSecrets?: unknown;
            memberSecretKey?: unknown;
          };
          const ownerOptional =
            frame?.op?.action === 'configure' ||
            frame?.op?.action === 'disable';
          if (
            !frame ||
            typeof frame !== 'object' ||
            Array.isArray(frame) ||
            !frame.op ||
            typeof frame.op !== 'object' ||
            (ownerOptional
              ? frame.owner !== undefined && typeof frame.owner !== 'string'
              : !frame.owner || typeof frame.owner !== 'string')
          )
            throw new BotError(
              400,
              'invalid_request',
              'missing owner or operation',
            );
          if (frame.version !== undefined) {
            if (
              typeof frame.version !== 'string' ||
              !validVersion(frame.version)
            )
              throw new BotError(
                400,
                'invalid_version',
                'invalid client semantic version',
              );
            if (majorMinor(frame.version) !== majorMinor(VERSION))
              throw new BotError(
                409,
                'version_mismatch',
                'client and host version mismatch',
              );
          }
          if (
            frame.configVersion !== undefined &&
            (typeof frame.configVersion !== 'number' ||
              !Number.isSafeInteger(frame.configVersion) ||
              frame.configVersion < 0)
          )
            throw new BotError(
              400,
              'invalid_request',
              'invalid config version',
            );
          if (frame.op.action === 'configure') {
            if (frame.config === undefined)
              throw new BotError(
                400,
                'invalid_request',
                'missing bot configuration',
              );
            const authoritative = frame.owner === '_hub';
            if (frame.config === null)
              host.disable(frame.configVersion, authoritative);
            else
              host.configure(frame.config, frame.configVersion, authoritative);
            return answer(response, 200, { configured: frame.config !== null });
          }
          if (frame.op.action === 'disable') {
            host.disable(frame.configVersion, frame.owner === '_hub');
            return answer(response, 200, { disabled: true });
          }
          if (frame.op.action === 'test') {
            if (!frame.config)
              throw new BotError(
                503,
                'bot_not_enabled',
                'bot model is not enabled',
              );
            await remoteCompletion(
              directory,
              frame.config,
              [{ id: 'test', role: 'user', content: 'reply OK' }],
              AbortSignal.timeout(15000),
              () => {},
              true,
            );
            return answer(response, 200, {
              tested: true,
              version: buildVersion(),
            });
          }
          // The Hub asks which members have a request queued or running, and renews the credential of each: no call of a
          // member, so nothing of his is changed, and nothing is kept but the token. `since` dates the earliest request of
          // each; a Hub that does not read it goes by `members`.
          if (frame.op.action === 'working') {
            if (frame.owner !== HUB_OWNER)
              throw new BotError(
                400,
                'invalid_request',
                'only the Hub asks which members work',
              );
            return answer(response, 200, {
              members: host.working(),
              since: host.workingSince(),
            });
          }
          // The Hub's console asks which model services the host has presets for, and what one offers to a key: the host's own presets and
          // its own probe, so the Hub keeps no list and calls no model. Only the Hub asks, as with who works.
          if (frame.op.action === 'providers' || frame.op.action === 'models') {
            if (frame.owner !== HUB_OWNER)
              throw new BotError(
                400,
                'invalid_request',
                'only the Hub asks for the model services',
              );
            return answer(
              response,
              200,
              frame.op.action === 'providers'
                ? { providers: providerList() }
                : await providerModels(frame.op),
            );
          }
          if (frame.op.action === 'renew')
            return answer(response, 200, {
              renewed: host.renew(
                frame.owner!,
                renewalToken(frame.mcpDelegation),
              ),
            });
          if ('config' in frame && frame.config !== undefined) {
            if (frame.config === null) host.disable(frame.configVersion);
            else host.configure(frame.config, frame.configVersion);
          }
          if (frame.op.action === 'claim')
            return answer(response, 200, {
              delivery: host.claim(frame.op.issuer),
            });
          if (frame.op.action === 'receipt') {
            if (!RECEIPT_STATES.has(frame.op.state))
              throw new BotError(
                400,
                'invalid_request',
                'invalid receipt state',
              );
            host.delivered(frame.op.receipt, frame.op.state);
            return answer(response, 200, {});
          }
          const context = frameContext(frame);
          if (frame.op.action === 'inbound') {
            if (!frame.config || !frame.route)
              throw new BotError(
                503,
                'bot_not_enabled',
                'bot is not configured',
              );
            return answer(
              response,
              200,
              host.inbound(
                frame.owner!,
                frame.op.request,
                frame.op.text,
                frame.config,
                frame.route,
                frame.op.files,
                frame.configVersion,
                context,
                keptMode(frame.op),
              ),
            );
          }
          return answer(
            response,
            200,
            host.run(
              frame.owner!,
              frame.op,
              frame.config ?? undefined,
              frame.route,
              false,
              frame.configVersion,
              context,
            ),
          );
        } catch (error) {
          if (error instanceof BotError)
            return answer(response, error.status, {
              code: error.code,
              message: error.message,
            });
          return answer(response, 500, {
            code: 'host_internal_error',
            message: 'bot host failed to complete request',
          });
        }
      },
    );
    await new Promise<void>((ok, fail) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === 'EINVAL' || error.code === 'ENAMETOOLONG') {
          fail(
            new Error(
              `unix socket path too long (${socketBytes} bytes, max ${maxSocketBytes}): ${socket}`,
            ),
          );
          return;
        }
        fail(error);
      };
      server.once('error', onError);
      server.listen(socket, () => {
        server.off('error', onError);
        ok();
      });
    });
    return async () => {
      await new Promise<void>((ok, fail) =>
        server.close((e) => (e ? fail(e) : ok())),
      );
      await host.close();
      await release();
    };
  } catch (error) {
    await bot?.close();
    await release();
    throw error;
  }
}

export async function runRemoteBot(args: string[]): Promise<number> {
  if (args.length !== 1 || !args[0] || !isAbsolute(args[0]))
    throw new Error('usage: circle remote-bot <private service directory>');
  process.umask(0o077);
  const close = await serveRemoteBot(args[0]);
  // What a member's bot may start here is the system's to say: the operator reads it at the start, not at the first refusal
  const confinement = confinementStatus();
  process.stderr.write(
    confinement.ok
      ? `circle remote-bot: what the bots of members start is held to their own folders by ${confinement.mechanism}\n`
      : `circle remote-bot: the bots of members start no command on this machine: ${confinement.reason}\n`,
  );
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      close().then(resolve, reject);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
  return 0;
}
