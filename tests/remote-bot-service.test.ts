// What a frame of the Hub says to the host that circle remote-bot starts: whose workspace, how many at once, and the
// credential with the address it is good for.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotError } from '../src/remote_bot.js';
import {
  frameContext,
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
  'over its socket the host says who has a request to the Hub alone, and takes a renewal only as a token for a member who has one',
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
    // Nobody has a request: the Hub is told so, and a member's frame is not the Hub's to ask with
    assert.deepEqual(await call({ owner: '_hub', op: { action: 'working' } }), {
      status: 200,
      body: { members: [] },
    });
    const refused = await call({ owner: 'member', op: { action: 'working' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'invalid_request');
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
