import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backgroundTestMode,
  presentWindow,
  type PresentedWindow,
} from '../src/background-test.ts';

test('the hidden mode holds only with a test fixture, and only for 1', () => {
  assert.equal(backgroundTestMode('1', true), 'hidden');
  for (const value of [undefined, '', '0', 'true', 'hidden', 'inactive'])
    assert.equal(backgroundTestMode(value, true), undefined, String(value));
  assert.equal(backgroundTestMode('1', false), undefined);
});

function window() {
  const calls: string[] = [];
  const target: PresentedWindow = {
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
  };
  return { target, calls };
}

test('a window comes up hidden, or shown as before', () => {
  for (const [mode, focus, expected] of [
    ['hidden', true, []],
    ['hidden', false, []],
    [undefined, false, ['show']],
    [undefined, true, ['show', 'focus']],
  ] as const) {
    const { target, calls } = window();
    presentWindow(target, mode, focus);
    assert.deepEqual(calls, expected, `${mode} ${focus}`);
  }
});
