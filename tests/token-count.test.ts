import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  characterCount,
  firstCharacters,
  lastCharacters,
  longerThan,
} from '../src/characters.js';
import { CheckpointStore, emptyContextState } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import {
  completeJson,
  pruneMessages,
  tokenLen,
} from '../src/middleware/tool_result_prune.js';
import { messageTokenEstimate } from '../src/request_budget.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import { cleanup, scratch } from './helpers.js';

// What a count is, character by character: a CJK character is a token, four others are one
function slowTokens(text: string): number {
  let cjk = 0;
  const characters = Array.from(text);
  for (const character of characters) {
    const code = character.codePointAt(0)!;
    if (
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2a6df)
    )
      cjk++;
  }
  return cjk + Math.ceil((characters.length - cjk) / 4);
}
// The first and last of every range the counts tell apart, halves of pairs among them
const EDGES = [
  0x20, 0x33ff, 0x3400, 0x4dbf, 0x4dc0, 0x4dff, 0x4e00, 0x9fff, 0xa000, 0xd7ff,
  0xd800, 0xd83f, 0xd840, 0xd869, 0xd86a, 0xdbff, 0xdc00, 0xdedf, 0xdee0,
  0xdfff, 0xe000, 0xf8ff, 0xf900, 0xfaff, 0xfb00, 0xffff,
].map((unit) => String.fromCharCode(unit));

/** The characters of long texts that were taken apart one by one while `run` ran. */
async function takenApart(t: TestContext, run: () => unknown): Promise<number> {
  const prototype = String.prototype as unknown as Record<symbol, unknown>;
  const iterate = String.prototype[Symbol.iterator];
  let characters = 0;
  prototype[Symbol.iterator] = function (this: string) {
    if (this.length > 1000) characters += this.length;
    return iterate.call(this);
  };
  cleanup(t, () => {
    prototype[Symbol.iterator] = iterate;
  });
  await run();
  prototype[Symbol.iterator] = iterate;
  return characters;
}

test('a count takes no long text apart, and is what every character says', async (t) => {
  for (let unit = 0; unit <= 0xffff; unit++) {
    const text = 'a' + String.fromCharCode(unit) + 'bc';
    if (tokenLen(text) !== slowTokens(text))
      assert.fail('the unit ' + unit.toString(16));
  }
  for (const a of EDGES)
    for (const b of EDGES)
      for (const c of EDGES) {
        const text = a + b + c;
        if (tokenLen(text) !== slowTokens(text))
          assert.fail(JSON.stringify(text));
      }
  const long = '第 1 行 😀 𠀀 text\n'.repeat(500);
  assert.equal(await takenApart(t, () => tokenLen(long)), 0);
  assert.equal(tokenLen(long), slowTokens(long));
});

test('the start, the end and the length of a text are of whole characters', () => {
  const texts = [
    '',
    'plain',
    '中文😀text',
    ...EDGES.flatMap((a) => EDGES.map((b) => a + b + 'x' + b + a)),
  ];
  for (const text of texts) {
    const characters = Array.from(text);
    assert.equal(characterCount(text), characters.length);
    for (let count = 0; count <= characters.length + 1; count++) {
      assert.equal(
        firstCharacters(text, count),
        characters.slice(0, count).join(''),
      );
      assert.equal(
        lastCharacters(text, count),
        characters.slice(Math.max(0, characters.length - count)).join(''),
      );
      assert.equal(longerThan(text, count), characters.length > count);
    }
  }
});

test('a text that does not end as JSON does is not parsed to find that out', (t) => {
  const parse = t.mock.method(JSON, 'parse');
  const log = '[12] src/module.ts:3 warning\n'.repeat(100);
  assert.equal(completeJson(log), false);
  assert.equal(completeJson('{"cut": "of'), false);
  assert.equal(parse.mock.callCount(), 0);
  for (const [text, complete] of [
    ['{"a": [1]}', true],
    [' \n[1, 2]\r\n\t ', true],
    ['[]', true],
    ['{"a": 1}\u00a0', false],
    ['[1] and [2]', false],
    ['{} {}', false],
    ['"text"', false],
    ['', false],
  ] as const)
    assert.equal(completeJson(text), complete, JSON.stringify(text));
});

test('a request is made ready without taking any stored text apart, and says of cut output what it was', async (t) => {
  const root = scratch(t, 'circle-token-count-');
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create('/fixture', 'scripted');
  const output = (n: number) => `第 ${n} 行 😀 line of output\n`.repeat(300);
  // A pair at the place where it is cut
  const large = '😀'.repeat(6000) + 'middle' + '𠀀'.repeat(900);
  const messages: Message[] = Array.from({ length: 8 }, (_, n): Message[] => [
    {
      id: 'call-' + n,
      role: 'assistant',
      content: 'running it',
      tool_calls: [{ id: 'c' + n, name: 'execute', args: { command: 'x' } }],
    },
    {
      id: 'result-' + n,
      role: 'tool',
      name: 'execute',
      tool_call_id: 'c' + n,
      content: n === 7 ? large : output(n),
    },
  ]).flat();
  store.append(session.id, messages);
  store.setContextState(session.id, {
    ...emptyContextState(),
    prunedIds: ['result-0'],
  });
  const model = new ScriptedModel([]);
  const manager = new ContextManager(store, root, {
    contextWindow: 200_000,
    // Characters, of which it has fewer than code units
    offloadChars: characterCount(output(1)),
    prune: { protectTokens: 9000, minimumTokens: 1, enabled: true },
  });
  let sent: Message[] = [];
  const apart = await takenApart(t, async () => {
    sent = await manager.prepare(
      session.id,
      model,
      'system',
      [],
      new AbortController().signal,
    );
  });
  assert.equal(apart, 0);
  const content = (id: string) =>
    sent.find((message) => message.id === id)!.content;
  const cut = (n: number) =>
    `${Array.from(output(n)).slice(0, 160).join('')}\n…[older tool output pruned to free context: ${Array.from(output(n)).length} characters originally. Call the tool again if you need the full text.]`;
  assert.equal(content('result-0'), cut(0));
  const pruned = store.contextState(session.id).prunedIds;
  assert.ok(pruned.length > 1 && pruned.length < 7, pruned.join());
  for (let n = 1; n < 7; n++)
    assert.equal(
      content('result-' + n),
      pruned.includes('result-' + n) ? cut(n) : output(n),
    );
  // Only the largest has more characters than a request takes
  const { offloaded } = store.contextState(session.id);
  assert.deepEqual(Object.keys(offloaded), ['result-7']);
  assert.ok(
    content('result-7').endsWith(
      `\n\n${'😀'.repeat(1600)}\n…\n${'𠀀'.repeat(800)}`,
    ),
  );
  const file = join(root, offloaded['result-7']!.slice(1));
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), large);
  // The estimate is that of the texts as they are sent
  assert.equal(
    messageTokenEstimate(sent),
    sent.reduce(
      (sum, message) =>
        sum +
        4 +
        slowTokens(message.content) +
        slowTokens(JSON.stringify(message.tool_calls ?? [])),
      0,
    ),
  );
  assert.deepEqual(
    pruneMessages(messages, { ...emptyContextState(), prunedIds: pruned })
      .filter((message) => pruned.includes(message.id))
      .map((message) => message.content),
    pruned.toSorted().map((id) => cut(Number(id.slice('result-'.length)))),
  );
});
