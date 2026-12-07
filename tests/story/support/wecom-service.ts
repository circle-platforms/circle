// A stand-in for the messaging service the member's WeChat Work account talks to, and the way the channel adapter of Circle
// (apps/wecom/adapter.ts, started the way its own entry starts it: serveChannel over the Hub's bot-runtime directory) is brought up
// in front of the Hub's channel door (support/fake-hub.ts). No real tenant, bot or account is reached; every name is synthetic and every
// address is loopback or the service's own host name, which the adapter's own fetch is told to answer here.
//
// What the stand-in speaks is the contract of the service, written from the types and the README of its own SDK
// (apps/wecom/node_modules/@wecom/aibot-node-sdk: README.md, dist/types/*.d.ts, dist/ws.d.ts, dist/crypto.d.ts), never from the
// adapter's reading of them:
//  - the long connection: the SDK's WSClient connects to `wsUrl` and sends { cmd: "aibot_subscribe", headers: { req_id }, body:
//    { bot_id, secret } }; the service answers { headers: { req_id }, errcode: 0, errmsg: "ok" }. It sends { cmd: "ping" } and the
//    service answers the same way. A message of a person arrives as { cmd: "aibot_msg_callback", headers: { req_id }, body: BaseMessage
//    (msgid, aibotid, chattype, from: { userid }, msgtype, and text, file or image) }. What the bot sends goes as { cmd:
//    "aibot_send_msg", headers: { req_id }, body: { chatid, ...SendMsgBody } } (markdown, or a file by media_id), and every frame the
//    SDK sends with a req_id is acknowledged with { headers: { req_id }, errcode, errmsg }.
//  - a file the bot sends is uploaded in three steps over the same connection (aibot_upload_media_init with { type, filename,
//    total_size, total_chunks, md5 }, answered with body { upload_id }; aibot_upload_media_chunk with { upload_id, chunk_index,
//    base64_data }; aibot_upload_media_finish with { upload_id }, answered with body { type, media_id, created_at }).
//  - a file a person sends arrives as a file message whose `file` is { url, aeskey }: the bytes behind the url are encrypted with
//    AES-256-CBC, the key being the Base64 aeskey, the IV its first 16 bytes and the padding PKCS#7 to a multiple of 32 bytes
//    (dist/crypto.d.ts decryptFile, README "文件下载解密"); the name comes in the Content-Disposition of the download.
//  - the enterprise's own interface (the adapter asks it who a sender is): gettoken answers { errcode, access_token, expires_in } and
//    batch/openuserid_to_userid answers { errcode, userid_list: [{ open_userid, userid }], invalid_open_userid_list }, as Tencent's
//    published server API does; the SDK's package does not carry these two, so they are the only shapes here that are not its own.
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { cleanup, scratch, until } from '../../helpers.js';
import type { BotScene } from './bot-scene.js';
import type { FakeHubChannel } from './fake-hub.js';

type TestContext = Parameters<typeof scratch>[0];

// ---- the messaging service ----------------------------------------------------------------------------------------------------

/** A person's account as the service knows it: the id a bot sees of the sender, and the enterprise's own user id. */
export interface WecomAccount {
  name: string;
  /** What the bot is given as the sender of a message. */
  openId: string;
  /** What the enterprise's interface says that sender is: the account the Hub binds to a member. */
  userId: string;
}

/** One message the bot sent to an account. */
export interface WecomSeen {
  kind: 'text' | 'file';
  /** The words of a text, as the bot wrote them (markdown). */
  text: string;
  /** The name and the bytes of a file. */
  name?: string;
  bytes?: Buffer;
}

export interface WecomService {
  /** The address of the long connection, as the SDK's `wsUrl` takes it. */
  wsUrl: string;
  /** What the administrator of the enterprise gives the Hub: the bot, the application that scans the code, and their secrets. */
  bot: string;
  botSecret: string;
  tenant: string;
  application: string;
  applicationSecret: string;
  /** The fetch the adapter is given: the service's own interface answers here, anything else goes where it was sent. */
  fetcher: typeof fetch;
  /** The path of every request the adapter made to the enterprise's own interface (who a sender is), in order. */
  enterpriseRequests: string[];
  /** An account of a person, made on first use. */
  account(name: string): WecomAccount;
  /** Whether the bot's long connection is up and was accepted. */
  connected(): boolean;
  /** The account says something to the bot in a one-to-one chat. */
  say(account: WecomAccount, text: string): void;
  /** The account sends the bot a file in a one-to-one chat. */
  sendFile(account: WecomAccount, name: string, bytes: Buffer): void;
  /** Everything the bot sent this account, in order. */
  received(account: WecomAccount): WecomSeen[];
  /** Waits until a message the bot sent this account fits; a failure says what the account had been sent. */
  waitFor(
    account: WecomAccount,
    fits: (message: WecomSeen) => boolean,
    label: string,
    timeout?: number,
  ): Promise<WecomSeen>;
}

const FILE_HOST = 'wwcdn.weixin.qq.com';
const API_HOST = 'qyapi.weixin.qq.com';

/** The bytes of a file the way the service hands them out: encrypted, with the key that opens them. */
function encrypted(bytes: Buffer): { data: Buffer; aeskey: string } {
  const key = randomBytes(32);
  const padding = 32 - (bytes.length % 32);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return {
    data: Buffer.concat([
      cipher.update(Buffer.concat([bytes, Buffer.alloc(padding, padding)])),
      cipher.final(),
    ]),
    aeskey: key.toString('base64'),
  };
}

export async function startWecomService(t: TestContext): Promise<WecomService> {
  const bot = 'synthetic-wecom-bot';
  const botSecret = 'synthetic-wecom-bot-secret';
  const tenant = 'synthetic-tenant';
  const application = 'synthetic-application';
  const applicationSecret = 'synthetic-application-secret';
  const accounts = new Map<string, WecomAccount>();
  const byOpenId = new Map<string, WecomAccount>();
  const sentTo = new Map<string, WecomSeen[]>();
  const uploads = new Map<
    string,
    { type: string; filename: string; chunks: Map<number, Buffer> }
  >();
  const media = new Map<string, { name: string; bytes: Buffer }>();
  const downloads = new Map<string, { name: string; data: Buffer }>();
  const tokens = new Set<string>();
  const enterpriseRequests: string[] = [];
  let counter = 0;
  let connection: WebSocket | undefined;

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  cleanup(t, async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw new Error('no address of the messaging service');

  server.on('connection', (socket) => {
    let accepted = false;
    socket.on('message', (data) => {
      let frame: {
        cmd?: string;
        headers?: { req_id?: string };
        body?: Record<string, unknown>;
      };
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      const reqId = frame.headers?.req_id ?? '';
      const answer = (
        errcode = 0,
        errmsg = 'ok',
        body?: Record<string, unknown>,
      ) =>
        socket.send(
          JSON.stringify({
            headers: { req_id: reqId },
            errcode,
            errmsg,
            ...(body ? { body } : {}),
          }),
        );
      if (frame.cmd === 'aibot_subscribe') {
        if (frame.body?.bot_id !== bot || frame.body?.secret !== botSecret)
          return answer(40013, 'invalid bot id or secret');
        accepted = true;
        connection = socket;
        return answer();
      }
      if (!accepted) return answer(40014, 'not authenticated');
      const body = frame.body ?? {};
      switch (frame.cmd) {
        case 'ping':
          return answer();
        case 'aibot_send_msg': {
          const to = String(body.chatid);
          const list = sentTo.get(to) ?? [];
          sentTo.set(to, list);
          if (body.msgtype === 'markdown')
            list.push({
              kind: 'text',
              text: String(
                (body.markdown as { content?: unknown } | undefined)?.content,
              ),
            });
          else if (body.msgtype === 'file') {
            const id = String(
              (body.file as { media_id?: unknown } | undefined)?.media_id,
            );
            const held = media.get(id);
            if (!held) return answer(40007, 'no such media');
            list.push({
              kind: 'file',
              text: '',
              name: held.name,
              bytes: held.bytes,
            });
          } else return answer(40008, 'message type not supported here');
          return answer();
        }
        case 'aibot_upload_media_init': {
          const id = 'upload-' + ++counter;
          uploads.set(id, {
            type: String(body.type),
            filename: String(body.filename),
            chunks: new Map(),
          });
          return answer(0, 'ok', { upload_id: id });
        }
        case 'aibot_upload_media_chunk': {
          const upload = uploads.get(String(body.upload_id));
          if (!upload) return answer(40009, 'no such upload');
          upload.chunks.set(
            Number(body.chunk_index),
            Buffer.from(String(body.base64_data), 'base64'),
          );
          return answer();
        }
        case 'aibot_upload_media_finish': {
          const upload = uploads.get(String(body.upload_id));
          if (!upload) return answer(40009, 'no such upload');
          const bytes = Buffer.concat(
            [...upload.chunks.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([, chunk]) => chunk),
          );
          const id = 'media-' + ++counter;
          media.set(id, { name: upload.filename, bytes });
          return answer(0, 'ok', {
            type: upload.type,
            media_id: id,
            created_at: new Date().toISOString(),
          });
        }
        default:
          return answer(40015, 'unknown command');
      }
    });
    socket.on('close', () => {
      if (connection === socket) connection = undefined;
    });
  });

  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  /** The enterprise's own interface, and the downloads of what a person sent. */
  const answerHttp = async (
    url: URL,
    init?: RequestInit,
  ): Promise<Response> => {
    if (url.hostname === FILE_HOST) {
      const held = downloads.get(url.pathname.split('/').pop() ?? '');
      if (!held) return new Response('gone', { status: 404 });
      return new Response(new Uint8Array(held.data), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(held.data.length),
          'content-disposition':
            "attachment; filename*=UTF-8''" + encodeURIComponent(held.name),
        },
      });
    }
    if (url.pathname === '/cgi-bin/gettoken') {
      if (
        url.searchParams.get('corpid') !== tenant ||
        url.searchParams.get('corpsecret') !== applicationSecret
      )
        return json({ errcode: 40001, errmsg: 'invalid credential' });
      const token = 'access-' + randomUUID();
      tokens.add(token);
      return json({
        errcode: 0,
        errmsg: 'ok',
        access_token: token,
        expires_in: 7200,
      });
    }
    if (url.pathname === '/cgi-bin/batch/openuserid_to_userid') {
      if (!tokens.has(url.searchParams.get('access_token') ?? ''))
        return json({ errcode: 42001, errmsg: 'access_token expired' });
      const asked = JSON.parse(String(init?.body ?? '{}')) as {
        open_userid_list?: string[];
      };
      const known = (asked.open_userid_list ?? []).flatMap((openId) => {
        const account = byOpenId.get(openId);
        return account ? [{ open_userid: openId, userid: account.userId }] : [];
      });
      return json({
        errcode: 0,
        errmsg: 'ok',
        userid_list: known,
        invalid_open_userid_list: (asked.open_userid_list ?? []).filter(
          (openId) => !byOpenId.has(openId),
        ),
      });
    }
    return new Response('not found', { status: 404 });
  };

  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input : input.url,
    );
    if (url.hostname === API_HOST) enterpriseRequests.push(url.pathname);
    return url.hostname === API_HOST || url.hostname === FILE_HOST
      ? answerHttp(url, init)
      : fetch(input, init);
  }) as typeof fetch;

  const push = (account: WecomAccount, content: Record<string, unknown>) => {
    if (!connection)
      throw new Error('the bot is not connected to the messaging service');
    const number = ++counter;
    connection.send(
      JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'aibot_msg_callback_' + number },
        body: {
          msgid: 'msg-' + number,
          aibotid: bot,
          chattype: 'single',
          from: { userid: account.openId },
          ...content,
        },
      }),
    );
  };

  const service: WecomService = {
    wsUrl: 'ws://127.0.0.1:' + address.port,
    bot,
    botSecret,
    tenant,
    application,
    applicationSecret,
    fetcher,
    enterpriseRequests,
    account(name) {
      let account = accounts.get(name);
      if (!account) {
        account = {
          name,
          openId: 'wo-synthetic-' + name,
          userId: 'synthetic-wecom-user-' + name,
        };
        accounts.set(name, account);
        byOpenId.set(account.openId, account);
      }
      return account;
    },
    connected: () => connection !== undefined,
    say(account, text) {
      push(account, { msgtype: 'text', text: { content: text } });
    },
    sendFile(account, name, bytes) {
      const sealed = encrypted(bytes);
      const id = 'download-' + ++counter;
      downloads.set(id, { name, data: sealed.data });
      push(account, {
        msgtype: 'file',
        file: {
          url: 'https://' + FILE_HOST + '/media/' + id,
          aeskey: sealed.aeskey,
        },
      });
    },
    received: (account) => [...(sentTo.get(account.openId) ?? [])],
    async waitFor(account, fits, label, timeout = 15_000) {
      let found: WecomSeen | undefined;
      await until(
        () => {
          found = (sentTo.get(account.openId) ?? []).find(fits);
          return found !== undefined;
        },
        {
          timeout,
          label: () =>
            label +
            '; the account had been sent: ' +
            JSON.stringify(
              (sentTo.get(account.openId) ?? []).map((one) =>
                one.kind === 'file' ? 'file ' + one.name : one.text,
              ),
            ),
        },
      );
      return found!;
    },
  };
  return service;
}

// ---- the channel adapter ------------------------------------------------------------------------------------------------------

/** What the tests use of apps/wecom/adapter.ts: the entry that starts it over a private directory. */
interface ChannelAdapter {
  serveChannel(
    directory: string,
    options?: {
      create?: (channel: {
        bot: string;
        secret: string;
        token: string;
        hub: string;
      }) => unknown;
      fetcher?: typeof fetch;
    },
  ): Promise<() => Promise<void>>;
}

interface WecomSdk {
  WSClient: new (options: Record<string, unknown>) => unknown;
}

const repository = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The adapter and its SDK, loaded at run time: a commit that has no adapter, or whose adapter's package was never installed,
 * makes a test that needs them fail by saying so, and the files of this folder still load there.
 */
async function loadAdapter(): Promise<{
  adapter: ChannelAdapter;
  sdk: WecomSdk;
}> {
  const folder = join(repository, 'apps', 'wecom');
  const entry = join(folder, 'adapter.ts');
  if (!existsSync(entry))
    throw new Error(
      '这个提交里没有企业微信通道（apps/wecom/adapter.ts），这个测试发不出一条企业微信消息',
    );
  if (!existsSync(join(folder, 'node_modules', '@wecom', 'aibot-node-sdk')))
    throw new Error(
      '这个提交里企业微信通道依赖的 @wecom/aibot-node-sdk 没有装（apps/wecom 里没有 node_modules），这个测试发不出一条企业微信消息',
    );
  const adapter = (await import(pathToFileURL(entry).href)) as ChannelAdapter;
  if (typeof adapter.serveChannel !== 'function')
    throw new Error(
      '这个提交里企业微信通道没有 serveChannel（启动通道的入口），这个测试发不出一条企业微信消息',
    );
  const sdk = createRequire(join(folder, 'package.json'))(
    '@wecom/aibot-node-sdk',
  ) as WecomSdk;
  return { adapter, sdk };
}

/** The way the adapter lets its SDK say nothing. */
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

export interface Wecom {
  service: WecomService;
  channel: FakeHubChannel;
}

/**
 * The messaging service, the adapter in front of the Hub's channel door and the Hub's own word to the adapter, as a deployment
 * has them: the administrator saved the channel, the adapter runs over the Hub's bot-runtime directory next to the bot host, the Hub
 * told it the channel, and its long connection to the service is up. With `selfBuiltApp: false` the enterprise has no application that
 * scans the code: the administrator saved none, and the Hub's word to the adapter has no identity.
 */
export async function startWecom(
  t: TestContext,
  scene: BotScene,
  options: { selfBuiltApp?: boolean } = {},
): Promise<Wecom> {
  const { adapter, sdk } = await loadAdapter();
  const service = await startWecomService(t);
  const channel = scene.bot.enableChannel({
    bot: service.bot,
    botSecret: service.botSecret,
    ...(options.selfBuiltApp === false
      ? {}
      : {
          tenant: service.tenant,
          application: service.application,
          applicationSecret: service.applicationSecret,
        }),
  });
  const close = await adapter.serveChannel(scene.hostDir, {
    create: (made) =>
      new sdk.WSClient({
        botId: made.bot,
        secret: made.secret,
        wsUrl: service.wsUrl,
        maxAuthFailureAttempts: 0,
        reconnectInterval: 200,
        logger: quiet,
      }),
    fetcher: service.fetcher,
  });
  cleanup(t, close);
  await channel.sync();
  await until(() => service.connected(), {
    timeout: 10_000,
    label: 'the adapter to connect to the messaging service',
  });
  return { service, channel };
}

/** Words that tell a person how to bind their account: the code the Hub issued for it, which they enter in the console. */
export const TELLS_THE_CODE = /绑定码 [0-9]{6}（[0-9]+ 分钟内有效）/;

/** The code a person was told to enter in the console, as they read it in what the bot sent them; undefined where there is none. */
export function codeToldIn(message: WecomSeen): string | undefined {
  return /绑定码 ([0-9]{6})（/.exec(message.text)?.[1];
}
