// Exercise the official WebSocket client against either a real Hub checkout or a self-contained mock Hub.
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as unixRequest } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { WSClient } from '@wecom/aibot-node-sdk';
import { ChannelSession, formatChannelNotice } from './adapter.ts';

async function loadRemoteBotService() {
  const srcPath = new URL('../../src/remote_bot_service.ts', import.meta.url);
  if (existsSync(srcPath)) {
    const { tsImport } = await import(
      new URL('../../node_modules/tsx/dist/esm/api/index.mjs', import.meta.url)
        .href
    );
    const [{ serveRemoteBot }, { VERSION }] = await Promise.all([
      tsImport('../../src/remote_bot_service.ts', import.meta.url),
      tsImport('../../src/version.ts', import.meta.url),
    ]);
    return { serveRemoteBot, VERSION };
  }
  const distPath = new URL('../../dist/remote_bot_service.js', import.meta.url);
  const [{ serveRemoteBot }, { VERSION }] = await Promise.all([
    import(distPath.href),
    import(new URL('../../dist/version.js', import.meta.url).href),
  ]);
  return { serveRemoteBot, VERSION };
}

const { serveRemoteBot, VERSION } = await loadRemoteBotService();
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

async function createMockHub(identity, channelConfig) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wecom-paired-mock-'));
  const runtimeDir = join(dataDir, 'bot-runtime');
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const a = { principal: { id: 'member-a' }, token: 'token-a' };
  const b = { principal: { id: 'member-b' }, token: 'token-b' };
  const membersByToken = new Map([
    [a.token, a],
    [b.token, b],
  ]);
  const issuer = sha256Hex(
    JSON.stringify(['bot-identity-v1', identity.tenant]),
  );
  const bindings = new Map([
    ['bound-a', a.principal.id],
    ['bound-b', b.principal.id],
  ]);
  const subjectByOwner = new Map([
    [a.principal.id, 'bound-a'],
    [b.principal.id, 'bound-b'],
  ]);
  const disabled = new Set();
  const staged = new Map();
  const storedFiles = new Map();
  const intents = new Map();
  const receipts = new Map();
  let botProfile = null;
  let channelToken = channelConfig.token;
  let botId = channelConfig.bot;

  const callHost = (frame) =>
    new Promise((ok, fail) => {
      const payload = Buffer.from(JSON.stringify(frame));
      const req = unixRequest(
        {
          socketPath: join(runtimeDir, 'host.sock'),
          path: '/chat',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': payload.length,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            ok({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }),
          );
        },
      );
      req.on('error', fail);
      req.end(payload);
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (url.pathname.startsWith('/api/bot/v1/files/')) {
      const auth = String(req.headers.authorization ?? '');
      const member = membersByToken.get(auth.replace(/^Bearer /, ''));
      if (!member) return reply(401, { code: 'UNAUTHORIZED' });
      if (disabled.has(member.principal.id))
        return reply(403, { code: 'BOT_DISABLED' });
      const sha = url.pathname.split('/').at(-1);
      if (req.method === 'PUT') {
        if (sha256Hex(rawBody) !== sha) return reply(422, {});
        storedFiles.set(`${member.principal.id}:${sha}`, rawBody);
        const ownerDir = join(
          runtimeDir,
          'files',
          sha256Hex(member.principal.id),
        );
        await mkdir(ownerDir, { recursive: true, mode: 0o700 });
        await writeFile(join(ownerDir, sha), rawBody);
        return reply(200, { sha256: sha, size: rawBody.length });
      }
      return reply(405, {});
    }

    if (url.pathname === '/api/bot/v1') {
      const auth = String(req.headers.authorization ?? '');
      const member = membersByToken.get(auth.replace(/^Bearer /, ''));
      if (!member) return reply(401, { code: 'UNAUTHORIZED' });
      if (disabled.has(member.principal.id))
        return reply(403, { code: 'BOT_DISABLED' });
      const ver = req.headers['bot-client-version'];
      if (typeof ver !== 'string' || !/^\d+\.\d+\.\d+/.test(ver))
        return reply(400, { code: 'BOT_VERSION_INVALID' });
      const op = JSON.parse(rawBody.toString('utf8'));
      const result = await callHost({
        owner: member.principal.id,
        op,
        version: ver,
        config: op.action === 'send' ? botProfile : undefined,
        route:
          op.action === 'send'
            ? {
                source: 'client',
                issuer,
                subject: subjectByOwner.get(member.principal.id) ?? null,
              }
            : undefined,
      });
      return reply(result.status, result.body);
    }

    const auth = String(req.headers.authorization ?? '');
    if (auth !== 'Bearer ' + channelToken)
      return reply(401, { code: 'UNAUTHORIZED' });

    if (url.pathname.startsWith('/api/bot-channel/v1/files/')) {
      const sha = url.pathname.split('/').at(-1);
      const encSub = req.headers['bot-member-subject'];
      if (typeof encSub !== 'string') return reply(403, {});
      const sub = Buffer.from(encSub, 'base64url').toString('utf8');
      const owner = bindings.get(sub);
      if (!owner || disabled.has(owner)) return reply(403, {});
      if (req.method === 'PUT') {
        if (sha256Hex(rawBody) !== sha) return reply(422, {});
        staged.set(`${owner}:${sha}`, rawBody);
        return reply(200, { sha256: sha, size: rawBody.length });
      }
      if (req.method === 'GET') {
        const rec = req.headers['bot-delivery-receipt'];
        if (typeof rec !== 'string') return reply(403, {});
        const intent = intents.get(rec);
        if (!intent || intent.body.file_sha256 !== sha) return reply(403, {});
        const bytes = storedFiles.get(`${owner}:${sha}`);
        if (!bytes) return reply(404, {});
        res.writeHead(200, { 'content-length': String(bytes.length) });
        res.end(bytes);
        return;
      }
    }

    if (url.pathname === '/api/bot-channel/v1') {
      const op = JSON.parse(rawBody.toString('utf8'));
      if (op.action === 'authorize') {
        const owner = bindings.get(op.subject);
        return reply(owner && !disabled.has(owner) ? 200 : 403, {});
      }
      if (op.action === 'decide') {
        const owner = bindings.get(op.subject);
        if (!owner || disabled.has(owner)) return reply(403, {});
        const result = await callHost({
          owner,
          op: {
            action: 'decide',
            conversation: op.conversation,
            interactionId: op.interactionId,
            decision: op.decision,
          },
          route: { source: 'channel', issuer, subject: op.subject },
        });
        return reply(result.status, result.body);
      }
      if (op.action === 'inbound') {
        const owner = bindings.get(op.subject);
        if (!owner || disabled.has(owner)) return reply(403, {});
        const ownerDir = join(runtimeDir, 'files', sha256Hex(owner));
        await mkdir(ownerDir, { recursive: true, mode: 0o700 });
        for (const f of op.files ?? []) {
          const bytes = staged.get(`${owner}:${f.sha256}`);
          if (!bytes) return reply(400, {});
          storedFiles.set(`${owner}:${f.sha256}`, bytes);
          await writeFile(join(ownerDir, f.sha256), bytes);
          staged.delete(`${owner}:${f.sha256}`);
        }
        const hash = createHash('sha256')
          .update(JSON.stringify([issuer, botId, op.subject, op.platformId]))
          .digest();
        hash[6] = (hash[6] & 15) | 0x80;
        hash[8] = (hash[8] & 63) | 0x80;
        const hex = hash.toString('hex');
        const requestUuid = [
          hex.slice(0, 8),
          hex.slice(8, 12),
          hex.slice(12, 16),
          hex.slice(16, 20),
          hex.slice(20, 32),
        ].join('-');
        const result = await callHost({
          owner,
          op: {
            action: 'inbound',
            request: requestUuid,
            text: op.text,
            files: op.files,
          },
          config: botProfile,
          route: { source: 'channel', issuer, subject: op.subject },
        });
        return reply(result.status, result.body);
      }
      if (op.action === 'next') {
        const result = await callHost({
          owner: 'channel',
          op: { action: 'claim', issuer },
        });
        const item = result.body?.delivery;
        if (!item) return reply(200, { delivery: null });
        const owner = bindings.get(item.subject);
        if (!owner || owner !== item.owner) {
          await callHost({
            owner: 'channel',
            op: {
              action: 'receipt',
              receipt: item.receipt,
              state: 'not_dispatched',
            },
          });
          return reply(200, { delivery: null });
        }
        const textSize = Buffer.byteLength(item.text, 'utf8');
        const textSha =
          textSize > 0 ? sha256Hex(Buffer.from(item.text, 'utf8')) : null;
        const fileSha = item.file?.sha256 ?? null;
        const fileSize = item.file?.size ?? null;
        const nameSha = item.file
          ? sha256Hex(Buffer.from(item.file.name, 'utf8'))
          : null;
        const size = textSize + (fileSize ?? 0);
        const combinedSha = sha256Hex(
          JSON.stringify({
            file_sha256: fileSha,
            file_size: fileSize,
            name_sha256: nameSha,
            text_sha256: textSha,
            text_size: textSize,
          }),
        );
        const intentObj = {
          sha256: combinedSha,
          size,
          text_sha256: textSha,
          text_size: textSize,
          file_sha256: fileSha,
          file_size: fileSize,
          name_sha256: nameSha,
        };
        const intentRecord = {
          digest: sha256Hex(JSON.stringify(intentObj)),
          body: {
            ...intentObj,
            receipt: item.receipt,
            member: owner,
          },
        };
        intents.set(item.receipt, intentRecord);
        return reply(200, {
          delivery: {
            subject: item.subject,
            receipt: item.receipt,
            role: item.role,
            ...(item.code ? { code: item.code } : {}),
            text: item.text,
            sha256: combinedSha,
            size,
            file: item.file ?? null,
            intent: intentObj,
          },
        });
      }
      if (op.action === 'receipt') {
        const intent = intents.get(op.receipt);
        if (!intent) return reply(404, {});
        receipts.set(op.receipt, {
          body: {
            intent: intent.digest,
            receipt: op.receipt,
            outcome: op.state,
            acknowledgment: op.acknowledgment ?? null,
          },
          member: intent.body.member,
        });
        const resHost = await callHost({
          owner: 'channel',
          op: { action: 'receipt', receipt: op.receipt, state: op.state },
        });
        return reply(resHost.status, resHost.body);
      }
    }
    return reply(404, {});
  });

  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    mode: 'mock',
    url,
    a,
    b,
    deps: { config: { dataDir } },
    logs: [],
    setBotProfile(profile) {
      botProfile = profile;
    },
    disableMember(principalId) {
      disabled.add(principalId);
    },
    getIntents(principalId) {
      return [...intents.values()].filter((i) => i.body.member === principalId);
    },
    getReceipt(receiptId) {
      return receipts.get(receiptId);
    },
    async close() {
      await new Promise((ok) => server.close(ok));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const hubSourceDir = process.argv[2];
let hub;
let realHubHelpers;
const identity = {
  application: 'app',
  tenant: 'test-tenant',
  secret: 'local-identity',
};
let channel;

if (hubSourceDir) {
  const moduleAt = (p) => import(pathToFileURL(resolve(hubSourceDir, p)).href);
  const { createTestServer } = await moduleAt('hub/server/testing.ts');
  const {
    setBotProfile,
    newChannel,
    channelProfileName,
    identityProfileName,
    identityIssuer,
  } = await moduleAt('hub/server/personal-bot.ts');
  const { recordReaderFor } = await moduleAt('hub/server/readers.ts');
  // A Hub from before decision 230 has no bind codes; the section that binds by a code is then left out.
  const bindCodes = await moduleAt('hub/server/bind-codes.ts').catch(
    () => null,
  );
  const realHub = await createTestServer();
  const a = await realHub.createUser('合成甲');
  const b = await realHub.createUser('合成乙');
  channel = {
    ...newChannel({
      bot: 'fixture',
      secret: 'local-channel',
      hub: realHub.url,
    }),
    enabled: true,
  };
  realHubHelpers = {
    setBotProfile,
    channelProfileName,
    identityProfileName,
    identityIssuer,
    recordReaderFor,
    realHub,
    bindCodesOf: bindCodes?.bindCodesOf,
  };
  hub = {
    mode: 'real',
    url: realHub.url,
    a,
    b,
    deps: realHub.deps,
    logs: realHub.logs,
    async close() {
      await realHub.close();
    },
  };
} else {
  channel = {
    bot: 'fixture',
    secret: 'local-channel',
    token: 'local-channel-token-' + randomUUID(),
    hub: 'http://127.0.0.1:0',
    enabled: true,
  };
  hub = await createMockHub(identity, channel);
  channel.hub = hub.url;
}

const home = join(hub.deps.config.dataDir, 'bot-runtime');
await mkdir(home, { recursive: true, mode: 0o700 });
const stop = await serveRemoteBot(home);
const inputs = [];
const sent = [];
const model = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks)).messages.at(-1).content;
  inputs.push(input);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [
    [{ role: 'assistant', content: 'reply ' + input }, null],
    [{}, 'stop'],
  ])
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'demo',
          model: 'model',
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
await new Promise((ok) => model.listen(0, '127.0.0.1', ok));
const aesKeyRaw = Buffer.alloc(32, 0x33);
const aesKey = aesKeyRaw.toString('base64').replace(/=+$/, '');
const inboundFilePlain = Buffer.from('paired-inbound-attachment-content');
const inboundPadLen = 32 - (inboundFilePlain.length % 32);
const inboundPadded = Buffer.concat([
  inboundFilePlain,
  Buffer.alloc(inboundPadLen, inboundPadLen),
]);
const inboundCipher = createCipheriv(
  'aes-256-cbc',
  aesKeyRaw,
  aesKeyRaw.subarray(0, 16),
);
inboundCipher.setAutoPadding(false);
const encryptedInbound = Buffer.concat([
  inboundCipher.update(inboundPadded),
  inboundCipher.final(),
]);
const inboundFileSha = sha256Hex(inboundFilePlain);

const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(ws, 'listening');
const sockets = [];
const uploadSessions = new Map();
const uploadedMedia = new Map();
ws.on('connection', (socket) => {
  sockets.push(socket);
  socket.on('message', (bytes) => {
    const frame = JSON.parse(bytes);
    if (frame.cmd === 'aibot_upload_media_init') {
      const upload_id = 'upload-' + randomUUID();
      uploadSessions.set(upload_id, {
        type: frame.body.type,
        filename: frame.body.filename,
        total_size: frame.body.total_size,
        total_chunks: frame.body.total_chunks,
        md5: frame.body.md5,
        chunks: new Map(),
      });
      socket.send(
        JSON.stringify({
          headers: frame.headers,
          errcode: 0,
          errmsg: 'ok',
          body: { upload_id },
        }),
      );
      return;
    }
    if (frame.cmd === 'aibot_upload_media_chunk') {
      const session = uploadSessions.get(frame.body.upload_id);
      if (session) {
        session.chunks.set(
          frame.body.chunk_index,
          Buffer.from(frame.body.base64_data, 'base64'),
        );
      }
      socket.send(
        JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: 'ok' }),
      );
      return;
    }
    if (frame.cmd === 'aibot_upload_media_finish') {
      const session = uploadSessions.get(frame.body.upload_id);
      const assembled = Buffer.concat(
        Array.from({ length: session.total_chunks }, (_, i) =>
          session.chunks.get(i),
        ),
      );
      assert.equal(assembled.length, session.total_size);
      assert.equal(
        createHash('md5').update(assembled).digest('hex'),
        session.md5,
      );
      const media_id = 'media-' + randomUUID();
      uploadedMedia.set(media_id, {
        type: session.type,
        filename: session.filename,
        bytes: assembled,
      });
      uploadSessions.delete(frame.body.upload_id);
      socket.send(
        JSON.stringify({
          headers: frame.headers,
          errcode: 0,
          errmsg: 'ok',
          body: {
            media_id,
            type: session.type,
            created_at: new Date().toISOString(),
          },
        }),
      );
      return;
    }
    if (frame.cmd === 'aibot_send_msg') sent.push(frame.body);
    socket.send(
      JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: 'ok' }),
    );
  });
});

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const adapter = new ChannelSession(
  home,
  (c) =>
    new WSClient({
      botId: c.bot,
      secret: c.secret,
      wsUrl: 'ws://127.0.0.1:' + ws.address().port,
      logger: quiet,
      maxAuthFailureAttempts: 0,
    }),
  async (url, options) => {
    const parsed = new URL(url);
    if (parsed.origin === hub.url) return fetch(url, options);
    if (parsed.hostname === 'wwcdn.weixin.qq.com') {
      return new Response(encryptedInbound, {
        status: 200,
        headers: {
          'content-length': String(encryptedInbound.length),
          'content-disposition': 'attachment; filename="paired-inbound.txt"',
        },
      });
    }
    if (parsed.pathname.endsWith('/gettoken'))
      return Response.json({
        errcode: 0,
        access_token: 'synthetic',
        expires_in: 7200,
      });
    const id = JSON.parse(options.body).open_userid_list[0];
    return Response.json({
      errcode: 0,
      userid_list: [{ open_userid: id, userid: 'bound-' + id }],
    });
  },
);
const app = async (member, body) => {
  const reply = await fetch(hub.url + '/api/bot/v1', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + member.token,
      'content-type': 'application/json',
      'Bot-Client-Version': VERSION,
    },
    body: JSON.stringify(body),
  });
  return { status: reply.status, data: await reply.json() };
};
async function until(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await adapter.flush();
    if (await check()) return;
    await wait(25);
  }
  throw Error(
    'channel condition did not finish (' +
      JSON.stringify({
        requests: inputs.length,
        deliveries: sent.length,
        log: hub.logs.slice(-2),
      }) +
      ')',
  );
}
const frame = (sender, id, content, kind = 'single') =>
  JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: id },
    body: {
      aibotid: channel.bot,
      msgid: id,
      msgtype: 'text',
      chattype: kind,
      from: { userid: sender },
      text: { content },
    },
  });
const fileFrame = (sender, id, url, aeskey) =>
  JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: id },
    body: {
      aibotid: channel.bot,
      msgid: id,
      msgtype: 'file',
      chattype: 'single',
      from: { userid: sender },
      file: { url, aeskey },
    },
  });
try {
  const modelProfile = {
    name: 'Test',
    model: 'model',
    endpoint: 'http://127.0.0.1:' + model.address().port + '/v1',
    protocol: 'openai',
    key: 'fixture-model-key',
  };
  if (realHubHelpers) {
    const {
      realHub,
      setBotProfile,
      identityProfileName,
      channelProfileName,
      identityIssuer,
    } = realHubHelpers;
    await setBotProfile(realHub.records.vault, modelProfile);
    await realHub.records.vault.put(
      identityProfileName,
      JSON.stringify(identity),
    );
    await realHub.records.vault.put(
      channelProfileName,
      JSON.stringify(channel),
    );
    await realHub.records.principals.bindExternalIdentity(
      hub.a.principal,
      identityIssuer(identity.tenant),
      'bound-a',
    );
    await realHub.records.principals.bindExternalIdentity(
      hub.b.principal,
      identityIssuer(identity.tenant),
      'bound-b',
    );
  } else {
    hub.setBotProfile(modelProfile);
  }
  adapter.configure(channel, identity);
  await until(() => sockets.length === 1);
  const ca = (await app(hub.a, { action: 'discover' })).data.current,
    cb = (await app(hub.b, { action: 'discover' })).data.current;
  sockets[0].send(frame('a', 'p1', 'first'));
  sockets[0].send(frame('a', 'p1', 'first'));
  sockets[0].send(frame('a', 'p2', 'ignored', 'group'));
  sockets[0].send(frame('b', 'p3', 'second'));
  await until(() => sent.length === 2);
  assert.deepEqual([...inputs].sort(), ['first', 'second']);
  assert.equal(
    (await app(hub.a, { action: 'history', conversation: cb, after: 0 }))
      .status,
    404,
  );
  const hist = await app(hub.a, {
    action: 'history',
    conversation: ca,
    after: 0,
  });
  assert.deepEqual(
    hist.data.events.map((e) => e.text),
    ['first', 'reply first'],
  );
  assert.equal(
    (
      await app(hub.a, {
        action: 'send',
        conversation: ca,
        request: randomUUID(),
        text: 'desktop',
      })
    ).status,
    200,
  );
  await until(() => sent.length === 4);
  const content = sent.map((x) => x.markdown?.content).filter(Boolean);
  assert.equal(content.filter((x) => x === '客户端消息：\ndesktop').length, 1);
  assert.equal(content.filter((x) => x === 'reply desktop').length, 1);
  assert.equal(sent.filter((x) => x.chatid === 'b').length, 1);

  sockets[0].send(frame('a', 'p-help', '帮助'));
  await until(() => sent.length === 5);
  assert.equal(sent[4].chatid, 'a');
  assert.equal(sent[4].markdown.content, formatChannelNotice('help', ''));

  sockets[0].send(
    fileFrame(
      'a',
      'p-file-in',
      'https://wwcdn.weixin.qq.com/paired-inbound.txt',
      aesKey,
    ),
  );
  sockets[0].send(frame('a', 'p-file-caption', 'analyze attachment'));
  await until(() => sent.length === 6);
  assert.ok(
    inputs.some(
      (text) =>
        text.includes('analyze attachment') &&
        text.includes('paired-inbound-attachment-content'),
    ),
  );
  assert.match(sent[5].markdown.content, /paired-inbound-attachment-content/);
  await assert.rejects(stat(join(home, 'staging', inboundFileSha)));

  const outboundBytes = Buffer.from('paired-outbound-attachment-content');
  const outboundSha = sha256Hex(outboundBytes);
  const putOutbound = await fetch(
    hub.url + '/api/bot/v1/files/' + outboundSha,
    {
      method: 'PUT',
      headers: {
        authorization: 'Bearer ' + hub.a.token,
        'content-length': String(outboundBytes.length),
      },
      body: outboundBytes,
    },
  );
  assert.equal(putOutbound.status, 200);
  assert.equal(
    (
      await app(hub.a, {
        action: 'send',
        conversation: ca,
        request: randomUUID(),
        text: 'check outbound file',
        files: [
          {
            name: 'paired-outbound.txt',
            sha256: outboundSha,
            size: outboundBytes.length,
          },
        ],
      })
    ).status,
    200,
  );
  await until(() => sent.length === 9);
  const outboundBatch = sent.slice(6, 9);
  assert.ok(
    outboundBatch.some(
      (x) => x.markdown?.content === '客户端消息：\ncheck outbound file',
    ),
  );
  const outboundFileMsg = outboundBatch.find((x) => x.msgtype === 'file');
  assert.ok(outboundFileMsg);
  assert.equal(outboundFileMsg.chatid, 'a');
  const deliveredMedia = uploadedMedia.get(outboundFileMsg.file.media_id);
  assert.ok(deliveredMedia);
  assert.equal(deliveredMedia.filename, 'paired-outbound.txt');
  assert.deepEqual(deliveredMedia.bytes, outboundBytes);
  assert.ok(
    outboundBatch.some((x) =>
      x.markdown?.content?.includes('paired-outbound-attachment-content'),
    ),
  );

  if (realHubHelpers) {
    const { realHub, recordReaderFor } = realHubHelpers;
    const intents = await realHub.records.store.findMany({
      kind: 'action',
      key: 'chat.notification.owner',
      values: [hub.a.principal.id],
    });
    assert.equal(intents.length, 8);
    for (const intent of intents) {
      const receipt = await realHub.records.store.getByKey(
        'effect',
        'chat-receipt:' + intent.body.receipt,
      );
      assert.equal(receipt.body.intent, intent.digest);
      assert.equal(receipt.body.outcome, 'issued');
      assert.equal(receipt.body.acknowledgment.code, 0);
      for (const record of [intent, receipt]) {
        assert.ok(
          await recordReaderFor(
            realHub.records,
            realHub.deps.runs,
            hub.a.principal,
          ).read(record.digest),
        );
        assert.equal(
          await recordReaderFor(
            realHub.records,
            realHub.deps.runs,
            hub.b.principal,
          ).read(record.digest),
          null,
        );
      }
    }
    await realHub.records.principals.setDisabled(
      realHub.admin.principal,
      hub.a.principal.id,
      true,
    );
  } else {
    const intents = hub.getIntents(hub.a.principal.id);
    assert.equal(intents.length, 8);
    for (const intent of intents) {
      const receipt = hub.getReceipt(intent.body.receipt);
      assert.equal(receipt.body.intent, intent.digest);
      assert.equal(receipt.body.outcome, 'issued');
      assert.equal(receipt.body.acknowledgment.code, 0);
    }
    hub.disableMember(hub.a.principal.id);
  }
  sockets[0].send(frame('a', 'p4', 'revoked'));
  await until(
    () =>
      adapter.db
        .prepare("SELECT count(*) AS n FROM batch WHERE state='failed'")
        .get().n === 1 && sent.length === 10,
  );
  assert.equal(inputs.includes('revoked'), false);
  assert.equal(sent[9].chatid, 'a');
  // A Hub that gives codes answers with one (the code notice); one that does not, with the plain refusal. Both say the account is not bound.
  assert.match(
    sent[9].markdown.content,
    /这个企业微信账号还没有绑定控制台账户/,
  );
  assert.equal(sent[9].markdown.content.includes('Hub'), false);
  let boundByCode = false;
  if (realHubHelpers?.bindCodesOf) {
    // Without the self-built application (decision 230): the Hub hands the adapter no identity and the sender id goes to the Hub as
    // it is. A person nobody is bound to gets a code from the bot; the member types it on the console (here: what the console does
    // with it), and the bot tells the person they are bound.
    const { realHub, identityProfileName, bindCodesOf } = realHubHelpers;
    await realHub.records.vault.remove(identityProfileName);
    adapter.configure(channel);
    await until(() => sockets.length === 2);
    sockets[1].send(frame('c', 'p6', 'hello'));
    await until(() => sent.length === 11);
    assert.equal(sent[10].chatid, 'c');
    const code = /填写绑定码 ([0-9]{6})/.exec(sent[10].markdown.content)?.[1];
    assert.ok(code, sent[10].markdown.content);
    const target = bindCodesOf(realHub.deps).take(hub.b.principal.id, code);
    assert.equal(target?.subject, 'c');
    await realHub.records.principals.bindExternalIdentity(
      hub.b.principal,
      target.issuer,
      target.subject,
    );
    assert.equal(await adapter.notify('c', hub.b.principal.name), true);
    await until(() => sent.length === 12);
    assert.equal(sent[11].chatid, 'c');
    assert.match(sent[11].markdown.content, /^已绑定控制台账户 /);
    sockets[1].send(frame('c', 'p7', 'after-bind'));
    await until(() => inputs.includes('after-bind') && sent.length === 13);
    assert.equal(sent[12].chatid, 'c');
    assert.match(sent[12].markdown.content, /reply after-bind/);
    boundByCode = true;
  }
  console.log(
    `Paired synthetic check passed (${hub.mode}): official SDK private frames, two members, group exclusion, deduplication, shared history, notice localization, inbound/outbound file transfer, scoped outbound receipts and disabled account${boundByCode ? ', and a code from the bot without a self-built application' : ''}.`,
  );
} finally {
  await adapter.close();
  for (const s of sockets) s.terminate();
  await new Promise((ok) => ws.close(ok));
  await new Promise((ok) => model.close(ok));
  await stop();
  await hub.close();
}
