import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  leaveOutRepetition,
  periodicTailPeriod,
  RepetitionMonitor,
  tokenEnds,
  tokenize,
  withoutRepeatedTail,
} from '../src/text_repetition.js';
import type { Message } from '../src/types.js';

const PREFIX =
  '日志确认：导出任务默认按天分片写入，必须先建好目录才能运行，不会自动创建。\n\n';
const FIRST = '`export settings split daily enable` 默认启用，需要先建目录。';
const SECOND = '`export index rebuild all` 重建全部导出索引。';
const CYCLE = `${FIRST}\n\n${SECOND}\n\n`;

const count = (text: string, part: string) => text.split(part).length - 1;

function stopped(content: string, extra: Partial<Message> = {}): Message {
  return {
    id: 'stopped',
    role: 'assistant',
    content,
    completion: { reason: 'missing', client_stop: 'repetition' },
    truncated: true,
    ...extra,
  };
}

test('a loop at the end of a response is cut back to what came before it and one round', () => {
  const text = PREFIX + CYCLE.repeat(11);
  // The text is one the monitor stops: the cut below is of a response it would have ended.
  const monitor = new RepetitionMonitor();
  let period: number | undefined;
  for (const piece of text.match(/[\s\S]{1,40}/gu) ?? [])
    period ??= monitor.feed(piece);
  assert.ok(period);

  const kept = withoutRepeatedTail(text);
  assert.ok(kept.startsWith(PREFIX));
  assert.equal(count(kept, FIRST), 1);
  assert.equal(count(kept, SECOND), 1);
  assert.ok(kept.length <= (PREFIX + CYCLE).length);
  // Cutting what is already cut changes nothing: one round is not a loop.
  assert.equal(withoutRepeatedTail(kept), kept);
});

test('a loop that ends in a word still being written is cut too', () => {
  const round = 'one two three four five six seven eight nine ten. ';
  const text = `Here is the answer. ${round.repeat(9)}one two thr`;
  const kept = withoutRepeatedTail(text);
  assert.ok(kept.startsWith('Here is the answer. '));
  assert.equal(count(kept, 'one two three'), 1);
  assert.ok(kept.length < text.length / 4);
});

test('text that does not end in a loop comes back as it is', () => {
  const table = Array.from(
    { length: 60 },
    (_, index) => `| test_case_${index} | PASS |`,
  ).join('\n');
  assert.equal(periodicTailPeriod(tokenize(table)), undefined);
  assert.equal(withoutRepeatedTail(table), table);

  const prose =
    'The device kept forwarding while the pool was rebuilt. No core file was written, and the session table drained within its timeout.';
  assert.equal(withoutRepeatedTail(prose), prose);
  assert.equal(withoutRepeatedTail(''), '');
});

test('token ends follow the tokens the monitor counts', () => {
  const text = '  Mixed 文本，With　Spaces\nand `code`。END ';
  const ends = tokenEnds(text);
  assert.deepEqual(
    ends.map((item) => item.token),
    tokenize(text),
  );
  for (const [index, item] of ends.entries())
    assert.equal(
      text.slice(0, item.end).toLowerCase().endsWith(item.token),
      true,
      `token ${index}`,
    );
});

test('only a response the monitor stopped is cut, and its calls and signed thinking stay', () => {
  const looping = PREFIX + CYCLE.repeat(11);
  const thinkingBlock = {
    type: 'thinking',
    thinking: 'check the manual first',
    signature: 'signed',
  };
  const call = { id: 'call-1', name: 'execute', args: { command: 'true' } };
  const message = stopped(looping, {
    thinking: 'check the manual first',
    tool_calls: [call],
    provider_content: [thinkingBlock, { type: 'text', text: looping }],
  });
  const before = structuredClone(message);
  const sent = leaveOutRepetition(message);

  assert.deepEqual(message, before);
  assert.equal(sent.content, withoutRepeatedTail(looping));
  assert.equal(sent.thinking, 'check the manual first');
  assert.deepEqual(sent.tool_calls, [call]);
  assert.deepEqual(sent.provider_content, [
    thinkingBlock,
    { type: 'text', text: sent.content },
  ]);
  assert.deepEqual(sent.completion, before.completion);

  // A response that ended some other way is the same object, whatever its text.
  const whole: Message = { id: 'whole', role: 'assistant', content: looping };
  assert.equal(leaveOutRepetition(whole), whole);
  const cutShort = stopped(looping);
  cutShort.completion = { reason: 'length' };
  assert.equal(leaveOutRepetition(cutShort), cutShort);
  // A stopped response with no loop left in its text is the same object too.
  const short = stopped('a short answer');
  assert.equal(leaveOutRepetition(short), short);
});

test('thinking that looped after the answer began is cut as well', () => {
  const round = 'weigh the first option against the second option again. ';
  const sent = leaveOutRepetition(
    stopped('Checking.', { thinking: `Plan. ${round.repeat(12)}` }),
  );
  assert.equal(sent.content, 'Checking.');
  assert.equal(count(sent.thinking ?? '', 'weigh the first option'), 1);
});
