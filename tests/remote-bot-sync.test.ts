import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import { ownerHashHex } from '../src/remote_bot_runtime.js';

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synth-sync-secret',
};

async function waitIdle(host: RemoteBot, owner: string, conv: string) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const h = host.run(owner, {
      action: 'history',
      conversation: conv,
      after: 0,
    });
    if (!h.active && h.queued.length === 0) return h;
    await new Promise<void>((ok) => setImmediate(ok));
  }
  throw new Error('timed out waiting for idle');
}

// The host is the Hub's machine, macOS or Linux
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};

test(
  'S18-2/S18-5: list, search by time/mindmap/keyword, and switch keep strict member isolation',
  windows,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'bot-conv-list-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const host = new RemoteBot(home, async (_h, _c, msgs) => {
      const last = msgs.at(-1)!.content;
      return `reply:${last}`;
    });
    t.after(() => host.close());

    const { current: c1 } = host.run('alice', { action: 'discover' });
    const bytes = Buffer.from('ospf-mindmap-data', 'utf8');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const dir = join(home, 'files', ownerHashHex('alice'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, sha), bytes);

    host.run(
      'alice',
      {
        action: 'send',
        conversation: c1,
        request: randomUUID(),
        text: 'compile ospf suite',
        files: [{ name: 'ospf-core.xmind', size: bytes.length, sha256: sha }],
      },
      config,
    );
    await waitIdle(host, 'alice', c1);

    const { conversation: c2 } = host.run('alice', {
      action: 'new',
      request: randomUUID(),
    });
    host.run(
      'alice',
      {
        action: 'send',
        conversation: c2,
        request: randomUUID(),
        text: 'compile bgp graceful restart',
      },
      config,
    );
    await waitIdle(host, 'alice', c2);

    // Another member's conversation never shows up in Alice's list or search.
    const { current: bobConv } = host.run('bob', { action: 'discover' });
    host.run(
      'bob',
      {
        action: 'send',
        conversation: bobConv,
        request: randomUUID(),
        text: 'bob private ospf query',
      },
      config,
    );
    await waitIdle(host, 'bob', bobConv);

    const listRes = host.run('alice', { action: 'list' });
    assert.equal(listRes.current, c2);
    assert.equal(listRes.conversations.length, 2);
    assert.ok(listRes.conversations.every((c) => c.id === c1 || c.id === c2));

    const byMap = host.run('alice', { action: 'search', mindmap: 'ospf-core' });
    assert.deepEqual(
      byMap.conversations.map((c) => c.id),
      [c1],
    );

    const byKeyword = host.run('alice', {
      action: 'search',
      query: 'graceful restart',
    });
    assert.deepEqual(
      byKeyword.conversations.map((c) => c.id),
      [c2],
    );

    const pastWindow = host.run('alice', {
      action: 'search',
      before: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(pastWindow.conversations.length, 0);

    const switched = host.run('alice', { action: 'switch', conversation: c1 });
    assert.deepEqual(switched, { current: c1 });
    assert.equal(host.run('alice', { action: 'discover' }).current, c1);

    assert.throws(
      () => host.run('bob', { action: 'switch', conversation: c1 }),
      /conversation not found/,
    );
  },
);
