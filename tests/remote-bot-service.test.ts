// What a frame of the Hub says to the host that circle remote-bot starts: whose workspace, how many at once, and the
// credential with the address it is good for.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotError } from '../src/remote_bot.js';
import { frameContext, serveRemoteBot } from '../src/remote_bot_service.js';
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
