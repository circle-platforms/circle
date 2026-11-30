import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { McpBearerConnection } from '../src/mcp_loader.js';
import { remoteBotRequest } from '../src/remote_bot_client.js';
import { cleanupServer } from './helpers.js';

type TestContext = Parameters<typeof cleanupServer>[0];

/** A Hub's bot door on loopback that keeps every body it was sent and answers with what the test gives. */
async function door(
  t: TestContext,
  answer: (body: Record<string, unknown>) => unknown,
) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text) as Record<string, unknown>;
    bodies.push(body);
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(answer(body)));
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port: McpBearerConnection = {
    server:
      'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp',
    binding: 'binding-1',
    assertActive() {},
    async token() {
      return 'token-1';
    },
  };
  return { bodies, port };
}

const send = (
  port: McpBearerConnection,
  op: Record<string, unknown>,
): Promise<Record<string, unknown>> =>
  remoteBotRequest(port, { ...op, binding: port.binding });

test('a window asks for its conversations, and the Hub is asked in the words of its contract, page after page', async (t) => {
  const { bodies, port } = await door(t, (body) =>
    body.cursor === undefined
      ? { current: 'c1', conversations: [{ id: 'c1' }], nextCursor: 'next' }
      : { current: 'c1', conversations: [{ id: 'c2' }] },
  );
  const listed = await send(port, { action: 'list' });
  assert.deepEqual(
    bodies.map((body) => body.action),
    ['list_conversations', 'list_conversations'],
  );
  assert.equal(bodies[0]!.limit, 100);
  assert.equal(bodies[1]!.cursor, 'next');
  assert.deepEqual(
    (listed.conversations as { id: string }[]).map((item) => item.id),
    ['c1', 'c2'],
  );
  assert.equal(listed.nextCursor, undefined);
  assert.equal(listed.current, 'c1');
  assert.equal(listed.binding, 'binding-1');
});

test('a search sends the Hub the words and the mind map it can look for, and keeps by time here, which the contract cannot', async (t) => {
  const { bodies, port } = await door(t, () => ({
    conversations: [
      { id: 'old', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'middle', updatedAt: '2026-06-01T00:00:00.000Z' },
      { id: 'new', updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: 'unknown-time' },
    ],
  }));
  const found = await send(port, {
    action: 'search',
    query: 'bgp',
    mindmap: 'login',
    after: '2026-03-01T00:00:00.000Z',
    before: '2026-09-01T00:00:00.000Z',
  });
  assert.deepEqual(bodies, [
    {
      action: 'list_conversations',
      limit: 100,
      query: 'bgp',
      mindmap: 'login',
    },
  ]);
  // Neither bound is sent: the contract has no time condition, and what has no time is not said to lie inside one
  assert.deepEqual(
    (found.conversations as { id: string }[]).map((item) => item.id),
    ['middle'],
  );
  const open = await send(port, {
    action: 'search',
    before: '2026-07-01T00:00:00.000Z',
  });
  assert.deepEqual(
    (open.conversations as { id: string }[]).map((item) => item.id),
    ['old', 'middle'],
  );
  await assert.rejects(
    send(port, { action: 'search', after: 'last week' }),
    /invalid time in search: after/,
  );
  assert.equal(
    bodies.length,
    2,
    'a search with a time that is not one sends nothing',
  );
});

test('a list longer than the pages that are read says that there is more', async (t) => {
  let page = 0;
  const { port } = await door(t, () => ({
    conversations: [{ id: 'c' + page++ }],
    nextCursor: 'more',
  }));
  const listed = await send(port, { action: 'list' });
  assert.equal((listed.conversations as unknown[]).length, 50);
  assert.equal(listed.nextCursor, 'more');
});

test('his answer on an approval goes to the Hub as the decision the contract names', async (t) => {
  const { bodies, port } = await door(t, () => ({ status: 'approved' }));
  for (const [decision, wire] of [
    ['approve', 'allow_once'],
    ['always', 'allow_session'],
    ['reject', 'deny'],
  ] as const)
    await send(port, {
      action: 'approve',
      conversation: 'c1',
      approval_id: 'a1',
      decision,
    });
  assert.deepEqual(bodies, [
    {
      action: 'decide',
      conversation: 'c1',
      interactionId: 'a1',
      decision: 'allow_once',
    },
    {
      action: 'decide',
      conversation: 'c1',
      interactionId: 'a1',
      decision: 'allow_session',
    },
    {
      action: 'decide',
      conversation: 'c1',
      interactionId: 'a1',
      decision: 'deny',
    },
  ]);
  await assert.rejects(
    send(port, {
      action: 'approve',
      conversation: 'c1',
      approval_id: 'a1',
      decision: 'maybe',
    }),
    /invalid approval decision/,
  );
  await assert.rejects(
    send(port, { action: 'approve', conversation: 'c1', decision: 'approve' }),
    /invalid approval decision/,
  );
  assert.equal(bodies.length, 3);
});

test('what the Hub has no operation for is not sent, and what it has goes as it is', async (t) => {
  const { bodies, port } = await door(t, () => ({ ok: true }));
  for (const action of [
    'switch',
    'deliverables',
    'read_deliverable',
    'approve_all',
    'nothing',
  ])
    await assert.rejects(
      send(port, { action, conversation: 'c1' }),
      /unknown remote bot operation/,
    );
  assert.deepEqual(bodies, []);
  const text = {
    action: 'send',
    conversation: 'c1',
    request: 'r1',
    text: 'hello',
    files: [{ name: 'a.km', size: 1, sha256: 'a'.repeat(64) }],
    replyTo: 'q1',
    mode: 'manual',
  };
  await send(port, text);
  await send(port, { action: 'queue_status', conversation: 'c1' });
  await send(port, {
    action: 'decide',
    conversation: 'c1',
    interactionId: 'a1',
    decision: 'deny',
  });
  assert.deepEqual(bodies, [
    text,
    { action: 'queue_status', conversation: 'c1' },
    {
      action: 'decide',
      conversation: 'c1',
      interactionId: 'a1',
      decision: 'deny',
    },
  ]);
  await assert.rejects(
    remoteBotRequest(port, {
      action: 'history',
      conversation: 'c1',
      after: 0,
      binding: 'other',
    }),
    /remote bot connection changed/,
  );
});
