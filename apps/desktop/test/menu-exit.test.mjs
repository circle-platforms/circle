import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoMenuExit, holdMenuExit } from './helpers/menu-exit.mjs';

// holdMenuExit says which schedule ran: a menu with no exit animation has gone before
// the input starts, and must not be reported as an exit that was held (#702).

/** A page with one menu, run in this process: the helper's functions see its DOM. */
function stubPage({ animations = [] } = {}) {
  const listeners = new Map();
  const surface = { id: 'terminal-terminal-7' };
  const active = {
    tagName: 'TEXTAREA',
    getAttribute: (name) => (name === 'aria-label' ? 'terminal input' : null),
    closest: (selector) =>
      selector === '[data-testid="terminal-screen"]' ? surface : null,
  };
  const menu = {
    dataset: {},
    style: {},
    state: 'open',
    mounted: true,
    addEventListener: (type, listener) => listeners.set(type, listener),
    getAnimations: () => animations,
  };
  const window = {};
  const document = {
    activeElement: active,
    querySelector: (selector) =>
      menu.mounted &&
      menu.state === 'closed' &&
      selector ===
        `[data-menu-exit-probe="${menu.dataset.menuExitProbe}"][data-state="closed"]`
        ? menu
        : null,
  };
  const run = async (fn, arg) => {
    const saved = { window: globalThis.window, document: globalThis.document };
    globalThis.window = window;
    globalThis.document = document;
    try {
      return await fn(arg);
    } finally {
      globalThis.window = saved.window;
      globalThis.document = saved.document;
    }
  };
  /** Radix removes the menu and returns the focus: its unmount event. */
  const unmount = async () => {
    menu.mounted = false;
    await run(() => listeners.get('focusScope.autoFocusOnUnmount')?.());
    await new Promise((resolve) => setImmediate(resolve));
  };
  const page = {
    locator: () => ({ evaluate: (fn) => run(fn, menu) }),
    evaluate: (fn, arg) => run(fn, arg),
    // Polls turn by turn, never by the clock: the stub's state changes between turns.
    waitForFunction: async (fn, arg) => {
      for (let turn = 0; turn < 1000; turn++) {
        if (await run(fn, arg)) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw Error('stub page: condition never held');
    },
  };
  return { page, menu, unmount };
}

test('a menu with no exit animation is reported as not animated', async () => {
  const { page, unmount } = stubPage();
  const finish = await holdMenuExit(page, '.term-menu[data-state="open"]');
  // The item is chosen: with nothing to play, the menu is removed at once.
  await unmount();
  const closed = await finish();
  assert.deepEqual(closed, {
    closed: true,
    animated: false,
    terminal: 'terminal-terminal-7',
    tag: 'TEXTAREA',
    label: 'terminal input',
  });
  assert.doesNotThrow(() => assertNoMenuExit(closed, 'stub'));
});

test('a closed menu that stays without animations is not animated either', async () => {
  const { page, menu, unmount } = stubPage();
  const finish = await holdMenuExit(page, '.term-menu[data-state="open"]');
  menu.state = 'closed';
  const closing = finish();
  await new Promise((resolve) => setImmediate(resolve));
  await unmount();
  const closed = await closing;
  assert.equal(closed.animated, false);
  assert.equal(closed.terminal, 'terminal-terminal-7');
});

test('an exit animation is held, finished and reported', async () => {
  let unmount;
  const animation = { finish: () => void unmount() };
  const stub = stubPage({ animations: [animation] });
  unmount = stub.unmount;
  const finish = await holdMenuExit(stub.page, '.term-menu[data-state="open"]');
  assert.equal(stub.menu.style.animationPlayState, 'paused');
  stub.menu.state = 'closed';
  const closed = await finish();
  assert.equal(closed.animated, true);
  assert.equal(closed.terminal, 'terminal-terminal-7');
  assert.throws(
    () => assertNoMenuExit(closed, 'stub'),
    /stub: expected a menu with no exit animation/,
  );
});

test('a report without the schedule fails', () => {
  assert.throws(
    () => assertNoMenuExit({ closed: true }, 'old helper'),
    /old helper: expected a menu with no exit animation/,
  );
});
