import test from 'node:test';
import assert from 'node:assert/strict';
import { attention } from '../src/attention.ts';
import { nativeText, systemNativeLocale } from '../src/native-text.ts';
import type { RuntimeUpdate } from '../src/runtime-protocol.ts';

const update = (
  interactions: object[],
  state: 'idle' | 'waiting' = 'idle',
  event?: object,
): RuntimeUpdate =>
  ({
    seq: 1,
    connected: true,
    snapshot: {
      sessions: [{ id: 's1', title: 'fix add', state }],
      interactions,
    },
    event,
  }) as unknown as RuntimeUpdate;

const en = nativeText('en');
const approval = {
  id: 'i1',
  sessionId: 's1',
  kind: 'approval',
  status: 'pending',
  title: 'execute · runs a shell command',
  tool: 'execute',
  command: 'npm test',
};

test('a new request is announced once and counted on the badge', () => {
  const seen = new Set<string>();
  const first = attention(update([approval], 'waiting'), seen, en);
  assert.equal(first.badge, 1);
  assert.equal(first.busy, true);
  assert.deepEqual(first.notices, [
    {
      title: 'Circle needs your approval',
      body: 'execute · npm test',
      sessionId: 's1',
    },
  ]);
  assert.deepEqual(
    attention(update([approval], 'waiting'), seen, en).notices,
    [],
  );
  // Answered: the badge clears and the id is forgotten.
  const answered = attention(
    update([{ ...approval, status: 'recorded' }], 'waiting'),
    seen,
    en,
  );
  assert.equal(answered.badge, 0);
  assert.equal(seen.size, 0);
});

test('the end of a turn is announced, an interrupted one is not, in the window language', () => {
  const seen = new Set<string>();
  const ended = attention(
    update([], 'idle', { kind: 'run_end', sessionId: 's1', payload: {} }),
    seen,
    nativeText('zh-CN'),
  );
  assert.deepEqual(ended.notices, [
    { title: 'Circle 已完成', body: 'fix add', sessionId: 's1' },
  ]);
  assert.equal(ended.busy, false);
  assert.deepEqual(
    attention(
      update([], 'idle', {
        kind: 'run_error',
        sessionId: 's1',
        payload: { interrupted: true },
      }),
      seen,
      en,
    ).notices,
    [],
  );
  // A subagent's run is not a session of its own here.
  assert.deepEqual(
    attention(
      update([], 'idle', { kind: 'run_end', sessionId: 'child', payload: {} }),
      seen,
      en,
    ).notices,
    [],
  );
});

test('a goal is announced when it ends or pauses by itself, with the reason, and not for a turn it goes on from', () => {
  const told = (event: object, locale: 'en' | 'zh-CN' = 'en') =>
    attention(
      update([], 'idle', { sessionId: 's1', payload: {}, ...event }),
      new Set(),
      nativeText(locale),
    ).notices.map(({ title, body }) => [title, body]);
  const goal = (event: string, more: object, locale?: 'en' | 'zh-CN') =>
    told(
      {
        kind: 'info',
        payload: {
          automation_notice: {
            kind: 'goal',
            event,
            goal: { objective: 'port the parser', status: 'active', ...more },
          },
        },
      },
      locale,
    );
  const paused = (by: string, reason: string, locale?: 'en' | 'zh-CN') =>
    goal('paused', { status: 'paused', pause: { by, reason } }, locale);
  const review = { verdict: 'complete', reason: 'the tests pass' };
  for (const kind of ['run_end', 'run_error'])
    assert.deepEqual(told({ kind, goalTells: true }), []);
  assert.deepEqual(goal('reviewed', { review }), []);
  assert.deepEqual(goal('ended', { status: 'complete', review }), [
    ['Goal complete', 'port the parser · the tests pass'],
  ]);
  assert.deepEqual(goal('ended', { status: 'impossible', review }, 'zh-CN'), [
    ['目标无法达成', 'port the parser · the tests pass'],
  ]);
  assert.deepEqual(paused('error', '429 quota'), [
    ['Goal paused', 'port the parser · 429 quota'],
  ]);
  assert.deepEqual(paused('budget', 'token budget reached', 'zh-CN'), [
    ['目标已暂停', 'port the parser · 已达到 token 预算'],
  ]);
  // The person's own doing
  for (const by of ['user', 'model', 'interrupt', 'closed', 'switched'])
    assert.deepEqual(paused(by, 'you paused it'), []);
});

test('the main process words follow the window language and the system at first', () => {
  assert.equal(systemNativeLocale(['zh-Hans-CN', 'en']), 'zh-CN');
  assert.equal(systemNativeLocale(['en-GB']), 'en');
  assert.equal(nativeText('zh-CN')('open folder'), '打开文件夹');
  assert.equal(nativeText('en')('open folder'), 'open folder');
});
