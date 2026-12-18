import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backgroundTestMode,
  presentWindow,
  type PresentedWindow,
} from '../src/background-test.ts';

test('a background mode holds only with a test fixture, and only for the values it names', () => {
  assert.equal(backgroundTestMode('1', true), 'hidden');
  assert.equal(backgroundTestMode('inactive', true), 'inactive');
  for (const value of [undefined, '', '0', 'true', 'hidden', 'INACTIVE'])
    assert.equal(backgroundTestMode(value, true), undefined, String(value));
  assert.equal(backgroundTestMode('1', false), undefined);
  assert.equal(backgroundTestMode('inactive', false), undefined);
});

function window() {
  const calls: string[] = [];
  const target: PresentedWindow = {
    show: () => calls.push('show'),
    showInactive: () => calls.push('showInactive'),
    focus: () => calls.push('focus'),
  };
  return { target, calls };
}

test('a window comes up hidden, shown without focus, or shown as before', () => {
  for (const [mode, focus, expected] of [
    ['hidden', true, []],
    ['inactive', true, ['showInactive']],
    ['inactive', false, ['showInactive']],
    [undefined, false, ['show']],
    [undefined, true, ['show', 'focus']],
  ] as const) {
    const { target, calls } = window();
    presentWindow(target, mode, focus);
    assert.deepEqual(calls, expected, `${mode} ${focus}`);
  }
});
