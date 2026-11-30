// abortable(): a wait that ends when its signal does. The work it waits for goes on without it; a failure of that work
// is nobody's to handle, also when the signal was aborted before the wait began.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { abortable } from '../src/watch.js';

const turns = async (): Promise<void> => {
  // A rejection nobody handles is reported once the turn that rejected it ends
  for (let turn = 0; turn < 3; turn++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

test("a wait gives the work's answer, and its failure, while the signal holds", async () => {
  const signal = new AbortController().signal;
  assert.equal(await abortable(Promise.resolve(7), signal), 7);
  await assert.rejects(
    abortable(Promise.reject(new Error('failed')), signal),
    /failed/,
  );
});

test('a wait ends with the reason of the signal when it aborts, and the work that fails after that is not reported', async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', note);
  try {
    const controller = new AbortController();
    let fail!: (error: Error) => void;
    const work = new Promise<never>((_resolve, reject) => (fail = reject));
    const waiting = abortable(work, controller.signal);
    controller.abort(new Error('stopped'));
    await assert.rejects(waiting, /stopped/);
    fail(new Error('late failure'));
    await turns();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', note);
  }
});

test('a wait on a signal that was aborted already ends at once, and the work that fails after that is not reported either', async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', note);
  try {
    let fail!: (error: Error) => void;
    const work = new Promise<never>((_resolve, reject) => (fail = reject));
    await assert.rejects(
      abortable(work, AbortSignal.abort(new Error('stopped before'))),
      /stopped before/,
    );
    fail(new Error('late failure'));
    await turns();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', note);
  }
});
