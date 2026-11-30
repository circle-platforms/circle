// What a frame of the Hub says to the host that circle remote-bot starts: whose workspace, how many at once, and the
// credential with the address it is good for.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  encodeMemberSecretKey,
  newMemberSecretKey,
  sealMemberSecret,
} from '../src/member_secret_seal.js';
import { BotError } from '../src/remote_bot.js';
import {
  frameContext,
  keptMode,
  renewalToken,
  serveRemoteBot,
} from '../src/remote_bot_service.js';
import { cleanup, scratch } from './helpers.js';

test('a frame says whose workspace, how many at once and what credential, and a field that is wrong refuses it', () => {
  assert.equal(frameContext({}), undefined);
  assert.deepEqual(
    frameContext({
      workspace: '/srv/hub/bot-runtime/workspaces/abc',
      limits: { concurrencyLimit: 4 },
      mcpDelegation: {
        token: 'cbd_member',
        url: 'https://192.0.2.5:7420/mcp',
        certificateSha256: 'a'.repeat(64),
      },
    }),
    {
      workspace: '/srv/hub/bot-runtime/workspaces/abc',
      concurrencyLimit: 4,
      hub: {
        token: 'cbd_member',
        url: 'https://192.0.2.5:7420/mcp',
        certificateSha256: 'a'.repeat(64),
      },
    },
  );
  // A credential alone is kept as it is: it goes nowhere without an address, which the host says
  assert.deepEqual(frameContext({ mcpDelegation: { token: 'cbd_member' } }), {
    hub: { token: 'cbd_member' },
  });
  for (const wrong of [
    { workspace: 'relative/path' },
    { workspace: 7 },
    { limits: { concurrencyLimit: 0 } },
    { limits: { concurrencyLimit: 1.5 } },
    { limits: { concurrencyLimit: '3' } },
    { limits: 3 },
    { mcpDelegation: 'cbd_member' },
    { mcpDelegation: { token: '' } },
    { mcpDelegation: { token: 'cbd_member', url: 7 } },
    { mcpDelegation: { token: 'cbd_member', certificateSha256: 7 } },
  ])
    assert.throws(
      () => frameContext(wrong),
      (error: unknown) => error instanceof BotError && error.status === 400,
      JSON.stringify(wrong),
    );
});

test(
  'over its socket the host takes the workspace of the frame only when it is that of the member, and the limit and the credential only when they are sound',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = scratch(t, 'rb-svc-');
    const stop = await serveRemoteBot(dir);
    cleanup(t, stop);
    const call = (frame: unknown) =>
      new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const payload = Buffer.from(JSON.stringify(frame));
          const req = request(
            {
              socketPath: join(dir, 'host.sock'),
              path: '/chat',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': payload.length,
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on('data', (chunk: Buffer) => chunks.push(chunk));
              response.on('end', () =>
                resolve({
                  status: response.statusCode ?? 500,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(payload);
        },
      );
    const own = join(
      dir,
      'workspaces',
      (await import('node:crypto'))
        .createHash('sha256')
        .update('member')
        .digest('hex'),
    );
    const discover = { action: 'discover' };
    const sound = await call({
      owner: 'member',
      op: discover,
      workspace: own,
      limits: { concurrencyLimit: 2 },
      mcpDelegation: { token: 'cbd_member', url: 'http://127.0.0.1:1/mcp' },
    });
    assert.equal(sound.status, 200);
    const queue = await call({
      owner: 'member',
      op: { action: 'queue_status' },
    });
    assert.equal(
      queue.body.concurrency_limit,
      2,
      'the limit of the frame holds',
    );
    const elsewhere = await call({
      owner: 'member',
      op: discover,
      workspace: join(dir, 'workspaces', 'someone-else'),
    });
    assert.equal(elsewhere.status, 503);
    assert.equal(elsewhere.body.code, 'workspace_mismatch');
    for (const wrong of [
      { limits: { concurrencyLimit: 0 } },
      { workspace: 'relative' },
      { mcpDelegation: { token: 7 } },
    ]) {
      const refused = await call({ owner: 'member', op: discover, ...wrong });
      assert.equal(refused.status, 400, JSON.stringify(wrong));
      assert.equal(refused.body.code, 'invalid_request');
    }
    // What the Hub says of itself is not a member's: the configuration frame carries no member and no context
    assert.equal(
      (
        await call({
          owner: '_hub',
          op: { action: 'configure' },
          config: null,
          configVersion: 3,
        })
      ).status,
      200,
    );
  },
);

test('a frame brings the sealed copies of his saved secrets and the key of his Circle when the call is his, and a field that is wrong refuses it without saying what the key was', () => {
  const key = newMemberSecretKey();
  const copy = sealMemberSecret(
    'DEVICE_PASS',
    'sw1pass-never-shown-to-the-model',
    key,
  );
  assert.deepEqual(frameContext({ memberSecrets: [copy] }), {
    memberSecrets: [copy],
  });
  assert.deepEqual(frameContext({ memberSecrets: [] }), { memberSecrets: [] });
  const both = frameContext({
    memberSecrets: [copy],
    memberSecretKey: encodeMemberSecretKey(key),
  });
  assert.deepEqual(both?.memberSecretKey, key);
  assert.deepEqual(
    frameContext({ memberSecretKey: encodeMemberSecretKey(key) })
      ?.memberSecretKey,
    key,
  );
  const refused = (frame: object) => {
    try {
      frameContext(frame);
    } catch (error) {
      assert.ok(
        error instanceof BotError && error.status === 400,
        JSON.stringify(frame).slice(0, 80),
      );
      return error.message;
    }
    throw new Error(
      'it was not refused: ' + JSON.stringify(frame).slice(0, 80),
    );
  };
  for (const wrong of [
    { memberSecrets: copy },
    { memberSecrets: ['DEVICE_PASS'] },
    { memberSecrets: [{ ...copy, name: 'lower' }] },
    {
      memberSecrets: [{ ...copy, envelope: { ...copy.envelope, alg: 'none' } }],
    },
    { memberSecrets: Array.from({ length: 1025 }, () => copy) },
    { memberSecretKey: 7 },
    { memberSecretKey: '' },
    { memberSecretKey: encodeMemberSecretKey(key) + 'A' },
    { memberSecretKey: encodeMemberSecretKey(key).slice(1) },
    { memberSecretKey: encodeMemberSecretKey(key).slice(0, 42) + '=' },
  ])
    refused(wrong);
  // What is said of a key that is wrong is that it is, not what it was
  const said = refused({
    memberSecretKey: encodeMemberSecretKey(key).slice(1),
  });
  assert.doesNotMatch(said, new RegExp(encodeMemberSecretKey(key).slice(1)));
});

test(
  'over its socket the host refuses a frame whose key is not a key, and answers without it',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = scratch(t, 'rb-svc-');
    const stop = await serveRemoteBot(dir);
    cleanup(t, stop);
    const call = (frame: unknown) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(frame));
        const req = request(
          {
            socketPath: join(dir, 'host.sock'),
            path: '/chat',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': payload.length,
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 500,
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
    const key = encodeMemberSecretKey(newMemberSecretKey());
    const sound = await call({
      owner: 'member',
      op: { action: 'discover' },
      memberSecrets: [],
      memberSecretKey: key,
    });
    assert.equal(sound.status, 200);
    assert.ok(!sound.text.includes(key));
    const wrong = key.slice(1);
    const refused = await call({
      owner: 'member',
      op: { action: 'discover' },
      memberSecretKey: wrong,
    });
    assert.equal(refused.status, 400);
    assert.equal(JSON.parse(refused.text).code, 'invalid_request');
    assert.ok(!refused.text.includes(wrong));
  },
);

test('a renewal brings the token and nothing else: the address is what his last call brought', () => {
  assert.equal(renewalToken({ token: 'cbd_member' }), 'cbd_member');
  for (const wrong of [
    undefined,
    'cbd_member',
    [],
    {},
    { token: '' },
    { token: 7 },
    { token: 'cbd_member', url: 'http://127.0.0.1:1/mcp' },
    { token: 'cbd_member', certificateSha256: 'a'.repeat(64) },
  ])
    assert.throws(
      () => renewalToken(wrong),
      (error: unknown) =>
        error instanceof BotError &&
        error.status === 400 &&
        error.code === 'invalid_request',
      JSON.stringify(wrong),
    );
});

test(
  'over its socket the host says who has a request, and since when, to the Hub alone, and takes a renewal only as a token for a member who has one',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = scratch(t, 'rb-svc-');
    const stop = await serveRemoteBot(dir);
    cleanup(t, stop);
    const call = (frame: unknown) =>
      new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const payload = Buffer.from(JSON.stringify(frame));
          const req = request(
            {
              socketPath: join(dir, 'host.sock'),
              path: '/chat',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': payload.length,
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on('data', (chunk: Buffer) => chunks.push(chunk));
              response.on('end', () =>
                resolve({
                  status: response.statusCode ?? 500,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(payload);
        },
      );
    // Nobody has a request: the Hub is told so, with no one to say since when, and a member's frame is not the Hub's to ask with
    assert.deepEqual(await call({ owner: '_hub', op: { action: 'working' } }), {
      status: 200,
      body: { members: [], since: {} },
    });
    const refused = await call({ owner: 'member', op: { action: 'working' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'invalid_request');
    // Another member has two requests waiting in the queue, accepted at two instants: the Hub is told he has them, and since
    // the earlier. One more has a request with no time that can be read: he is named, with nothing said of since when. The
    // member with none is still not named. The queue is the host's own file, which a second connection fills
    const queue = new DatabaseSync(join(dir, 'chat.sqlite'));
    try {
      const bot = queue.prepare(
        'INSERT INTO bot(owner,id,current) VALUES(?,?,?)',
      );
      const conversation = queue.prepare(
        'INSERT INTO conversation(id,owner,request) VALUES(?,?,?)',
      );
      const wait = queue.prepare(
        'INSERT INTO queued(conversation,request,body,at) VALUES(?,?,?,?)',
      );
      const body = JSON.stringify({ text: 'compile', files: [] });
      bot.run('waiting', 'bot-waiting', 'conversation-1');
      conversation.run('conversation-1', 'waiting', 'first');
      conversation.run('conversation-2', 'waiting', 'second');
      wait.run('conversation-1', 'later', body, '2031-01-05T08:10:00.000Z');
      wait.run('conversation-2', 'earlier', body, '2031-01-05T08:05:00.000Z');
      bot.run('undated', 'bot-undated', 'conversation-3');
      conversation.run('conversation-3', 'undated', 'third');
      wait.run('conversation-3', 'unread', body, 'not a time');
    } finally {
      queue.close();
    }
    assert.deepEqual(await call({ owner: '_hub', op: { action: 'working' } }), {
      status: 200,
      body: {
        members: ['undated', 'waiting'],
        since: { waiting: '2031-01-05T08:05:00.000Z' },
      },
    });
    // A renewal for a member with no request is not taken
    const token = { token: 'cbd_renewed' };
    assert.deepEqual(
      await call({
        owner: 'member',
        op: { action: 'renew' },
        mcpDelegation: token,
      }),
      { status: 200, body: { renewed: false } },
    );
    for (const wrong of [
      {},
      { mcpDelegation: 'cbd_renewed' },
      { mcpDelegation: { token: '' } },
      {
        mcpDelegation: { token: 'cbd_renewed', url: 'http://127.0.0.1:1/mcp' },
      },
      {
        mcpDelegation: {
          token: 'cbd_renewed',
          certificateSha256: 'a'.repeat(64),
        },
      },
    ]) {
      const answered = await call({
        owner: 'member',
        op: { action: 'renew' },
        ...wrong,
      });
      assert.equal(answered.status, 400, JSON.stringify(wrong));
      assert.equal(answered.body.code, 'invalid_request');
    }
  },
);

test('a message of the chat platform says the approval mode the Hub keeps and the conversation it keeps it for, and a mode that is wrong refuses the frame', () => {
  assert.equal(keptMode({}), undefined);
  assert.deepEqual(keptMode({ mode: 'manual' }), { mode: 'manual' });
  assert.deepEqual(keptMode({ mode: 'auto', modeConversation: 'c-1' }), {
    mode: 'auto',
    conversation: 'c-1',
  });
  // A conversation named with no mode says nothing
  assert.equal(keptMode({ modeConversation: 'c-1' }), undefined);
  for (const wrong of [
    { mode: 'always' },
    { mode: true },
    { mode: null },
    { mode: 'manual', modeConversation: 7 },
    { mode: 'manual', modeConversation: '' },
  ])
    assert.throws(
      () => keptMode(wrong),
      (error: unknown) => error instanceof BotError && error.status === 400,
      JSON.stringify(wrong),
    );
});

test(
  'over its socket the host says which conversation is his current one to a frame that brings nothing but the question, and sets the mode a message brings on the conversation named with it',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = scratch(t, 'rb-mode-');
    const stop = await serveRemoteBot(dir);
    cleanup(t, stop);
    const call = (frame: unknown) =>
      new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const payload = Buffer.from(JSON.stringify(frame));
          const req = request(
            {
              socketPath: join(dir, 'host.sock'),
              path: '/chat',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': payload.length,
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on('data', (chunk: Buffer) => chunks.push(chunk));
              response.on('end', () =>
                resolve({
                  status: response.statusCode ?? 500,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(payload);
        },
      );
    const config = {
      name: 'Synthetic',
      protocol: 'openai',
      endpoint: 'http://127.0.0.1:1/v1',
      model: 'demo-bot',
      key: 'synthetic-mode-key',
    };
    // What the Hub asks before a message of the chat platform: the member, the model connection, and the question
    const asked = await call({
      owner: 'member',
      op: { action: 'discover' },
      config,
      configVersion: 1,
    });
    assert.equal(asked.status, 200);
    const current = asked.body.current as string;
    assert.match(current, /^[0-9a-f-]{36}$/);
    const modeOf = async () =>
      (
        await call({
          owner: 'member',
          op: { action: 'history', conversation: current, after: 0 },
        })
      ).body.mode;
    assert.equal(await modeOf(), 'auto');
    const heard = (extra: Record<string, unknown>) =>
      call({
        owner: 'member',
        // A word the host answers itself, so no model is called
        op: {
          action: 'inbound',
          request: randomUUID(),
          text: 'help',
          ...extra,
        },
        config,
        configVersion: 1,
        route: { source: 'channel', issuer: 'chat', subject: 'chat-member' },
      });
    assert.equal(
      (await heard({ mode: 'manual', modeConversation: current })).status,
      200,
    );
    assert.equal(await modeOf(), 'manual');
    const refused = await heard({ mode: 'always', modeConversation: current });
    assert.equal(refused.status, 400);
    assert.equal(
      await modeOf(),
      'manual',
      'a frame that is refused changes nothing',
    );
    assert.equal((await heard({ mode: 'auto' })).status, 200);
    assert.equal(await modeOf(), 'auto');
  },
);
