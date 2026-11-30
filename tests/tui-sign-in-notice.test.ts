import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpStatus } from '../src/mcp_loader.js';
import { signInEnded } from '../src/tui/sign_in_notice.js';

const row = (name: string, rest: Partial<McpStatus> = {}): McpStatus => ({
  name,
  connection: `https://${name.toLowerCase()}.example/mcp`,
  tools: [],
  error: '',
  ...rest,
});
/** A server that waits for the person: its sign-in page is up. */
const waiting = (name: string): McpStatus =>
  row(name, {
    error: 'waiting for sign-in in the browser',
    authorize: `https://${name.toLowerCase()}.example/authorize`,
  });
const tools = (count: number): string[] =>
  Array.from({ length: count }, (_, n) => `mcp__x__tool_${n}`);

test('a server that waits for the person is silent while it waits and says once that it is signed in, with its tools', () => {
  const asked = signInEnded(new Set(), [waiting('Hub')]);
  assert.deepEqual(asked.notices, []);
  assert.deepEqual([...asked.waiting], ['Hub']);
  // Its status changes while it waits: nothing is said, and it still waits
  const still = signInEnded(asked.waiting, [waiting('Hub')]);
  assert.deepEqual(still.notices, []);
  assert.deepEqual([...still.waiting], ['Hub']);
  // The person signed in on the page: the server is connected
  const done = signInEnded(still.waiting, [row('Hub', { tools: tools(2) })]);
  assert.deepEqual(done.notices, [
    { text: 'MCP Hub signed in · 2 tools', failed: false },
  ]);
  assert.deepEqual([...done.waiting], []);
  // Every later change of its status leaves it alone
  assert.deepEqual(
    signInEnded(done.waiting, [row('Hub', { tools: tools(2) })]).notices,
    [],
  );
});

test('one tool is one tool, and a server that connects with none says so', () => {
  assert.deepEqual(
    signInEnded(new Set(['Docs']), [row('Docs', { tools: tools(1) })]).notices,
    [{ text: 'MCP Docs signed in · 1 tool', failed: false }],
  );
  assert.deepEqual(signInEnded(new Set(['Docs']), [row('Docs')]).notices, [
    { text: 'MCP Docs signed in · 0 tools', failed: false },
  ]);
});

test('a sign-in that failed is a failure line, with what the server says and how to try again', () => {
  const failed = row('Hub', {
    error: 'sign-in failed: the server refused the sign-in (access_denied)',
  });
  assert.deepEqual(signInEnded(new Set(['Hub']), [failed]).notices, [
    {
      text: 'MCP Hub · sign-in failed: the server refused the sign-in (access_denied) · /mcp reconnect Hub tries again',
      failed: true,
    },
  ]);
  // A server that signed in and then could not be connected says so the same way
  assert.deepEqual(
    signInEnded(new Set(['Hub']), [row('Hub', { error: 'HTTP 502' })]).notices,
    [
      {
        text: 'MCP Hub · HTTP 502 · /mcp reconnect Hub tries again',
        failed: true,
      },
    ],
  );
});

test('a server that did not wait for the person says nothing, whatever becomes of it', () => {
  for (const status of [
    row('Files', { tools: tools(3) }),
    row('Files', { error: 'the connection ended; reconnecting' }),
    row('Files', { error: 'disabled' }),
  ])
    assert.deepEqual(signInEnded(new Set(), [status]), {
      waiting: new Set(),
      notices: [],
    });
});

test('a server that was taken out, turned off or put to the person ended nothing to tell', () => {
  // Taken out of the settings while it waited
  assert.deepEqual(signInEnded(new Set(['Hub']), []), {
    waiting: new Set(),
    notices: [],
  });
  // Turned off
  assert.deepEqual(
    signInEnded(new Set(['Hub']), [row('Hub', { error: 'disabled' })]),
    { waiting: new Set(), notices: [] },
  );
  // A server of the project that waits for the person's approval, not for a sign-in
  assert.deepEqual(
    signInEnded(new Set(['Hub']), [row('Hub', { approval: 'pending' })]),
    { waiting: new Set(), notices: [] },
  );
});

test('each server is told on its own: the ones that wait go on waiting', () => {
  const next = signInEnded(new Set(['A', 'B', 'C']), [
    row('A', { tools: tools(4) }),
    waiting('B'),
    row('C', { error: 'sign-in failed: the sign-in was cancelled' }),
    row('D', { tools: tools(1) }),
  ]);
  assert.deepEqual(
    next.notices.map((notice) => notice.text),
    [
      'MCP A signed in · 4 tools',
      'MCP C · sign-in failed: the sign-in was cancelled · /mcp reconnect C tries again',
    ],
  );
  assert.deepEqual([...next.waiting], ['B']);
});

test('what a server says is not kept with its control codes', () => {
  const said = signInEnded(new Set(['Hub']), [
    row('Hub', { error: 'sign-in failed: \u001b[31mdenied\u001b[0m\u0007' }),
  ]).notices[0]!.text;
  assert.equal(
    said,
    'MCP Hub · sign-in failed: denied · /mcp reconnect Hub tries again',
  );
});
