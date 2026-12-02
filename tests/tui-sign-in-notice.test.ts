import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpStatus } from '../src/mcp_loader.js';
import { isSignInRow, signInChanges } from '../src/tui/sign_in_notice.js';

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
const NOTHING = {
  waiting: new Set(),
  rows: new Map(),
  started: [],
  ended: [],
};

test('a server that waits for the person has a row while it waits and says once, in its place, that it is signed in, with its tools', () => {
  const asked = signInChanges(new Set(), [waiting('Hub')]);
  assert.deepEqual(asked.started, [
    {
      name: 'Hub',
      text: "MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened",
    },
  ]);
  assert.deepEqual(asked.ended, []);
  assert.deepEqual([...asked.waiting], ['Hub']);
  assert.deepEqual([...asked.rows], [['Hub', asked.started[0]!.text]]);
  assert.equal(isSignInRow('◌ ' + asked.started[0]!.text), true);
  assert.equal(isSignInRow('● MCP Hub signed in · 2 tools'), false);
  // Its status changes while it waits: nothing more is said, it still waits, and its row reads the same
  const still = signInChanges(asked.waiting, [waiting('Hub')]);
  assert.deepEqual([still.started, still.ended], [[], []]);
  assert.deepEqual([...still.waiting], ['Hub']);
  assert.deepEqual(still.rows, asked.rows);
  // The person signed in on the page: the server is connected
  const done = signInChanges(still.waiting, [row('Hub', { tools: tools(2) })]);
  assert.deepEqual(done.started, []);
  assert.deepEqual(done.ended, [
    { name: 'Hub', text: 'MCP Hub signed in · 2 tools' },
  ]);
  assert.deepEqual([...done.waiting], []);
  // Every later change of its status leaves it alone
  assert.deepEqual(
    signInChanges(done.waiting, [row('Hub', { tools: tools(2) })]),
    NOTHING,
  );
});

test('a server signed in to by a code has the code in its row', () => {
  const asked = signInChanges(new Set(), [
    row('Docs', {
      error: 'enter the code WDJB-MJHT on the sign-in page',
      authorize: 'https://docs.example/device',
      code: 'WDJB-MJHT',
    }),
  ]);
  assert.deepEqual(asked.started, [
    {
      name: 'Docs',
      text: "MCP Docs · enter the code WDJB-MJHT on the sign-in page\n/mcp shows the page's address if no browser opened",
    },
  ]);
});

test('one tool is one tool, and a server that connects with none says so', () => {
  assert.deepEqual(
    signInChanges(new Set(['Docs']), [row('Docs', { tools: tools(1) })]).ended,
    [{ name: 'Docs', text: 'MCP Docs signed in · 1 tool' }],
  );
  assert.deepEqual(signInChanges(new Set(['Docs']), [row('Docs')]).ended, [
    { name: 'Docs', text: 'MCP Docs signed in · 0 tools' },
  ]);
});

test('a sign-in that failed is a failure line, with what the server says and how to try again', () => {
  const failed = row('Hub', {
    error: 'sign-in failed: the server refused the sign-in (access_denied)',
  });
  assert.deepEqual(signInChanges(new Set(['Hub']), [failed]).ended, [
    {
      name: 'Hub',
      text: 'MCP Hub · sign-in failed: the server refused the sign-in (access_denied) · /mcp reconnect Hub tries again',
      failed: true,
    },
  ]);
  // A server that signed in and then could not be connected says so the same way
  assert.deepEqual(
    signInChanges(new Set(['Hub']), [row('Hub', { error: 'HTTP 502' })]).ended,
    [
      {
        name: 'Hub',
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
    assert.deepEqual(signInChanges(new Set(), [status]), NOTHING);
});

test('a server that was taken out, turned off or put to the person ended with nothing to tell: its row is taken away', () => {
  const gone = { ...NOTHING, ended: [{ name: 'Hub' }] };
  // Taken out of the settings while it waited
  assert.deepEqual(signInChanges(new Set(['Hub']), []), gone);
  // Turned off
  assert.deepEqual(
    signInChanges(new Set(['Hub']), [row('Hub', { error: 'disabled' })]),
    gone,
  );
  // A server of the project that waits for the person's approval, not for a sign-in
  assert.deepEqual(
    signInChanges(new Set(['Hub']), [row('Hub', { approval: 'pending' })]),
    gone,
  );
});

test('each server is told on its own: the ones that wait go on waiting', () => {
  const next = signInChanges(new Set(['A', 'B', 'C']), [
    row('A', { tools: tools(4) }),
    waiting('B'),
    row('C', { error: 'sign-in failed: the sign-in was cancelled' }),
    row('D', { tools: tools(1) }),
  ]);
  assert.deepEqual(next.started, []);
  assert.deepEqual(
    next.ended.map((line) => line.text),
    [
      'MCP A signed in · 4 tools',
      'MCP C · sign-in failed: the sign-in was cancelled · /mcp reconnect C tries again',
    ],
  );
  assert.deepEqual([...next.waiting], ['B']);
});

test("a server that takes another's sign-in waits with it without a row, and is said to have connected under it, by its title", () => {
  const borrower = (rest: Partial<McpStatus>): McpStatus =>
    row('Hub-beds', { signInOf: 'Hub', title: 'Test environments', ...rest });
  const needs = { error: 'needs the sign-in of Hub' };
  const asked = signInChanges(new Set(), [waiting('Hub'), borrower(needs)]);
  assert.deepEqual(
    asked.started.map((line) => line.name),
    ['Hub'],
  );
  assert.deepEqual([...asked.waiting], ['Hub', 'Hub-beds']);
  // The Hub is signed in to before the other server has connected with that sign-in
  const first = signInChanges(asked.waiting, [
    row('Hub', { tools: tools(2) }),
    borrower(needs),
  ]);
  assert.deepEqual(first.ended, [
    { name: 'Hub', text: 'MCP Hub signed in · 2 tools' },
  ]);
  assert.deepEqual([...first.waiting], ['Hub-beds']);
  const second = signInChanges(first.waiting, [
    row('Hub', { tools: tools(2) }),
    borrower({ tools: tools(3) }),
  ]);
  assert.deepEqual(second.ended, [
    {
      name: 'Hub-beds',
      under: 'Hub',
      text: 'MCP Hub · Test environments connected · 3 tools',
    },
  ]);
  // One without a title goes by its name, and one that could not connect is a failure line that names the entry
  assert.deepEqual(
    signInChanges(new Set(['Hub-beds']), [
      row('Hub-beds', { signInOf: 'Hub', tools: tools(1) }),
    ]).ended[0]!.text,
    'MCP Hub · Hub-beds connected · 1 tool',
  );
  assert.deepEqual(
    signInChanges(new Set(['Hub-beds']), [borrower({ error: 'HTTP 502' })])
      .ended,
    [
      {
        name: 'Hub-beds',
        under: 'Hub',
        text: 'MCP Hub · Test environments · HTTP 502 · /mcp reconnect Hub-beds tries again',
        failed: true,
      },
    ],
  );
});

test('what a server says is not kept with its control codes', () => {
  const said = signInChanges(new Set(['Hub']), [
    row('Hub', { error: 'sign-in failed: \u001b[31mdenied\u001b[0m\u0007' }),
  ]).ended[0]!.text;
  assert.equal(
    said,
    'MCP Hub · sign-in failed: denied · /mcp reconnect Hub tries again',
  );
});

test('the row of a server that waits follows what it waits for: the page, then the code to type on it', () => {
  const asked = signInChanges(new Set(), [waiting('Docs')]);
  // A sign-in by code names its page first and the code a moment later
  const coded = signInChanges(asked.waiting, [
    row('Docs', {
      error: 'enter the code WDJB-MJHT on the sign-in page',
      authorize: 'https://docs.example/device',
      code: 'WDJB-MJHT',
    }),
  ]);
  assert.deepEqual([coded.started, coded.ended], [[], []]);
  assert.deepEqual(
    [...coded.rows],
    [
      [
        'Docs',
        "MCP Docs · enter the code WDJB-MJHT on the sign-in page\n/mcp shows the page's address if no browser opened",
      ],
    ],
  );
  assert.notDeepEqual(coded.rows, asked.rows);
});

test("a server's own row goes by its name, whatever title its entry carries", () => {
  const titled = { title: 'Team docs' };
  const asked = signInChanges(new Set(), [{ ...waiting('docs'), ...titled }]);
  assert.match(asked.started[0]!.text!, /^MCP docs · waiting for sign-in/);
  assert.equal(
    signInChanges(asked.waiting, [row('docs', { ...titled, tools: tools(1) })])
      .ended[0]!.text,
    'MCP docs signed in · 1 tool',
  );
  assert.equal(
    signInChanges(asked.waiting, [row('docs', { ...titled, error: 'nope' })])
      .ended[0]!.text,
    'MCP docs · nope · /mcp reconnect docs tries again',
  );
});
