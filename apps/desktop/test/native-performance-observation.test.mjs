import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import {
  terminalAxDiagnosticRequired,
  appendNativeEditorText,
  armNativeFeedback,
  captureNativeTranscriptAnchor,
  settledNativeTranscriptAnchor,
  terminalObservationRows,
  terminalVisibilityCohorts,
} from './helpers/native-performance-observation.mjs';

function renderer() {
  let runtimeListener,
    inputListener,
    now = 0,
    unsubscribed = 0,
    timeoutCallback;
  const frames = [];
  const message = {
    dataset: { messageId: 'message-middle' },
    textContent: 'persisted history123',
    closest: () => null,
    getBoundingClientRect: () => ({
      width: 500,
      height: 80,
      top: 110,
      bottom: 190,
    }),
  };
  const transcript = {
    scrollTop: 500,
    closest: () => null,
    getBoundingClientRect: () => ({
      width: 500,
      height: 600,
      top: 100,
      bottom: 700,
    }),
    querySelectorAll: () => [message],
  };
  const header = { textContent: 'target conversation' };
  const document = {
    querySelector: (selector) =>
      selector === '.transcript'
        ? transcript
        : selector === '.session-title'
          ? header
          : null,
    addEventListener: (_, listener) => {
      inputListener = listener;
    },
    removeEventListener: () => {
      inputListener = undefined;
    },
  };
  const window = {
    circleDesktop: {
      onRuntime: (listener) => {
        runtimeListener = listener;
        return () => {
          unsubscribed++;
        };
      },
    },
  };
  const location = { hash: '#/session/target' };
  const context = {
    window,
    document,
    location,
    performance: { now: () => now },
    setTimeout: (callback) => {
      timeoutCallback = callback;
      return 1;
    },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => frames.push(fn),
  };
  return {
    window,
    document,
    header,
    message,
    location,
    get unsubscribed() {
      return unsubscribed;
    },
    install: (condition, selector = '#target') =>
      runInNewContext(
        '(' + armNativeFeedback.toString() + ')',
        context,
      )({ kind: 'click', selector, condition }),
    click: (target) =>
      inputListener({ target: target ?? { closest: () => true } }),
    paste: (text, trusted) =>
      inputListener({
        target: { closest: () => true },
        isTrusted: trusted,
        clipboardData: {
          getData: (type) => (type === 'text/plain' ? text : ''),
        },
      }),
    timeout: () => timeoutCallback(),
    backend: (id) => runtimeListener({ snapshot: { activeSessionId: id } }),
    frame: () => {
      now += 16;
      frames.shift()?.();
    },
    anchor: () =>
      runInNewContext(
        '(' + captureNativeTranscriptAnchor.toString() + ')',
        context,
      )(),
    transcript,
    advance: (ms) => {
      now += ms;
    },
    settled: (options) =>
      runInNewContext(
        '(' + settledNativeTranscriptAnchor.toString() + ')',
        context,
      )(options),
  };
}

test('session feedback requires real backend, route, header and visible body, without a tail marker', async () => {
  const r = renderer();
  r.install({
    session: {
      id: 'target',
      title: 'target conversation',
      content: 'persisted history',
    },
  });
  let finished = false;
  r.window.__circleNativePerfPending.then(() => {
    finished = true;
  });
  r.click();
  r.backend('other');
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, false);
  r.backend('target');
  r.location.hash = '#/session/other';
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, false);
  r.location.hash = '#/session/target';
  r.header.textContent = 'wrong owner';
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, false);
  r.header.textContent = 'target conversation';
  r.message.getBoundingClientRect = () => ({
    width: 500,
    height: 80,
    top: -100,
    bottom: -20,
  });
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, false);
  r.message.getBoundingClientRect = () => ({
    width: 500,
    height: 80,
    top: 110,
    bottom: 190,
  });
  r.frame();
  r.frame();
  assert.ok((await r.window.__circleNativePerfPending) > 0);
  assert.equal(r.unsubscribed, 1);
});

test('scroll anchor records the actual visible stable message and pixel offset', () => {
  const r = renderer();
  const anchor = r.anchor();
  assert.equal(anchor.id, 'message-middle');
  assert.equal(anchor.offset, 10);
  assert.equal(anchor.scrollTop, 500);
  r.message.getBoundingClientRect = () => ({
    width: 500,
    height: 80,
    top: -100,
    bottom: -20,
  });
  assert.throws(() => r.anchor(), /no visible message/);
});

test('actual UI parse/frame and AX observations remain distinct; missing hooks never borrow raw-read timing', () => {
  const producer = 1700000000000,
    event = {
      terminalId: 'pty',
      sequence: 42,
      kind: 'data',
      at: new Date(producer + 3).toISOString(),
      data: `NATIVE_PERF ${producer} 1\r\n`,
    };
  const timing = [
    {
      terminalId: 'pty',
      phase: 'replay-response',
      afterSequence: 40,
      cursor: 45,
      at: producer + 7,
    },
    {
      terminalId: 'pty',
      eventSequence: 42,
      phase: 'write-enqueued',
      at: producer + 8,
    },
    {
      terminalId: 'pty',
      eventSequence: 42,
      phase: 'write-parsed',
      at: producer + 10,
    },
    {
      terminalId: 'pty',
      eventSequence: 42,
      phase: 'write-frame',
      at: producer + 45,
    },
  ];
  const [row] = terminalObservationRows([event], timing, [
    { sourceAt: producer, sampleAt: producer + 1000 },
  ]);
  assert.equal(row.producerToRuntimeMs, 3);
  assert.equal(row.replayResponseAt, producer + 7);
  assert.equal(row.producerToParsedMs, 10);
  assert.equal(row.producerToFrameMs, 45);
  assert.equal(row.producerToAxMs, 1000);
  const [missing] = terminalObservationRows(
    [event],
    [timing[0]],
    [{ sourceAt: producer, sampleAt: producer + 1000 }],
  );
  assert.equal(missing.frameAt, undefined);
  assert.equal('producerToFrameMs' in missing, false);
});

test('visibility eligibility preserves mixed raw and distinguishes reveal recovery', () => {
  const rows = [
    { terminalId: 't', producerAt: 20, frameAt: 40, producerToFrameMs: 20 },
    { terminalId: 't', producerAt: 60, frameAt: 110, producerToFrameMs: 50 },
    { terminalId: 't', producerAt: 120, frameAt: 150, producerToFrameMs: 30 },
    { terminalId: 'other', producerAt: 120, frameAt: 150 },
  ];
  const copy = structuredClone(rows);
  const result = terminalVisibilityCohorts(rows, [
    { terminalId: 't', phase: 'view-active', at: 10, visibilityEpoch: 1 },
    { terminalId: 't', phase: 'view-inactive', at: 50, visibilityEpoch: 2 },
    { terminalId: 't', phase: 'view-active', at: 100, visibilityEpoch: 3 },
  ]);
  assert.deepEqual(rows, copy);
  assert.deepEqual(
    result.map((r) => r.visibilityCohort),
    [
      'continuously-visible',
      'hidden-recovery',
      'continuously-visible',
      'unknown',
    ],
  );
  assert.equal(result[1].revealToFrameMs, 10);
  assert.equal(result[1].producerToFrameMs, 50);
  assert.equal(result[2].visibilityEpoch, 3);
});

test('file feedback targets the unique visible expected file and workspace, ignoring hidden Monaco first matches', async () => {
  const r = renderer();
  const node = (textContent, hidden = false) => ({
    textContent,
    closest: () => (hidden ? {} : null),
    getBoundingClientRect: () => ({
      width: hidden ? 0 : 500,
      height: hidden ? 0 : 80,
    }),
  });
  const hiddenEditor = node('PERF_SECOND', true);
  const liveEditor = node('PERF_README');
  let directory = '/wrong-owner';
  const view = {
    ...node(''),
    querySelector: (selector) =>
      selector === '.file-view-filename strong'
        ? node('README.md')
        : { getAttribute: () => 'workspace source: workspace: ' + directory },
    querySelectorAll: () => [hiddenEditor, liveEditor],
  };
  r.document.querySelectorAll = () => [{ ...view, closest: () => ({}) }, view];
  r.document.querySelector = () => hiddenEditor;
  r.install({
    selector: '.monaco-editor .view-lines',
    file: { path: 'README.md', sourceDirectory: '/actual-owner' },
    text: 'PERF_README',
  });
  let finished = false;
  r.window.__circleNativePerfPending.then(() => (finished = true));
  r.click();
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(
    finished,
    false,
    'same content in a different workspace cannot satisfy the metric',
  );
  directory = '/actual-owner';
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(
    finished,
    true,
    'visible matching resource succeeds despite stale hidden editor first',
  );
});

test('file save feedback cannot use a hidden matched toolbar while visible buffer remains unsaved', async () => {
  const r = renderer();
  const toolbar = {
    textContent: 'unsaved changes',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 500, height: 40 }),
  };
  const view = {
    closest: () => null,
    getBoundingClientRect: () => ({ width: 500, height: 800 }),
    querySelector: (selector) =>
      selector === '.file-view-filename strong'
        ? { textContent: 'README.md' }
        : { getAttribute: () => 'workspace source: workspace: /actual-owner' },
    querySelectorAll: () => [
      { ...toolbar, textContent: 'all changes saved', closest: () => ({}) },
      toolbar,
    ],
  };
  r.document.querySelectorAll = () => [view];
  r.install({
    selector: '.file-view-toolbar',
    file: { path: 'README.md', sourceDirectory: '/actual-owner' },
    text: 'all changes saved',
  });
  let finished = false;
  r.window.__circleNativePerfPending.then(() => (finished = true));
  r.click();
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, false);
  toolbar.textContent = 'all changes saved';
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(finished, true);
});

test('timeout evidence distinguishes a replaced link that opens the file without starting the metric clock', async () => {
  const r = renderer();
  const armed = {
    isConnected: false,
    getAttribute: (name) => (name === 'href' ? 'SECOND.md#L1' : 'file'),
  };
  const clicked = {
    isConnected: true,
    getAttribute: (name) => (name === 'href' ? 'SECOND.md#L1' : null),
  };
  const node = {
    textContent: 'PERF_SECOND',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 500, height: 80 }),
  };
  const view = {
    ...node,
    querySelector: (selector) =>
      selector === '.file-view-filename strong'
        ? { textContent: 'SECOND.md' }
        : { getAttribute: () => 'workspace source: workspace: /actual-owner' },
    querySelectorAll: () => [node],
  };
  r.document.querySelector = () => armed;
  r.document.querySelectorAll = (selector) =>
    selector === '.file-view'
      ? [view]
      : selector === '[data-perf-target="file"]'
        ? []
        : [];
  r.install({
    selector: '.monaco-editor .view-lines',
    file: { path: 'SECOND.md', sourceDirectory: '/actual-owner' },
    text: 'PERF_SECOND',
  });
  const rejected = assert.rejects(
    r.window.__circleNativePerfPending,
    /timed out/,
  );
  // The browser target is the replacement real anchor without test-only attributes.
  r.click({ closest: (selector) => (selector === 'a' ? clicked : null) });
  r.timeout();
  await rejected;
  const record = r.window.__circleNativePerfFeedbackDiagnostics[0];
  assert.equal(record.started, false);
  assert.equal(record.armedConnected, false);
  assert.equal(record.clicks[0].href, 'SECOND.md#L1');
  assert.equal(record.clicks[0].dataFlag, null);
  assert.equal(record.clicks[0].matchesSelector, false);
  assert.equal(record.fileState[0].targets[0].text, 'PERF_SECOND');
});

test('natural source href starts feedback after React replaces the armed anchor', async () => {
  const r = renderer();
  const selector = '.transcript a[href="SECOND.md#L1"]';
  const old = { isConnected: false };
  const replacement = {
    isConnected: true,
    getAttribute: (name) => (name === 'href' ? 'SECOND.md#L1' : null),
  };
  const node = {
    textContent: 'PERF_SECOND',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 500, height: 80 }),
  };
  const view = {
    ...node,
    querySelector: (query) =>
      query === '.file-view-filename strong'
        ? { textContent: 'SECOND.md' }
        : { getAttribute: () => 'workspace source: workspace: /actual-owner' },
    querySelectorAll: () => [node],
  };
  r.document.querySelector = () => old;
  r.document.querySelectorAll = (query) =>
    query === '.file-view' ? [view] : [replacement];
  r.install(
    {
      selector: '.monaco-editor .view-lines',
      file: { path: 'SECOND.md', sourceDirectory: '/actual-owner' },
      text: 'PERF_SECOND',
    },
    selector,
  );
  r.click({
    closest: (query) =>
      query === selector || query === 'a' ? replacement : null,
  });
  r.frame();
  r.frame();
  await r.window.__circleNativePerfPending;
  const record = r.window.__circleNativePerfFeedbackDiagnostics[0];
  assert.equal(record.started, true);
  assert.equal(record.clicks[0].sameArmed, false);
  assert.equal(record.clicks[0].dataFlag, null);
  assert.equal(record.clicks[0].matchesSelector, true);
  assert.equal(record.frames, 2);
});

test('editor append clicks the visible Monaco surface and uses native keyboard input, never a readonly IME textarea', async () => {
  const calls = [];
  const file = {
    locator: (selector) => {
      assert.equal(selector, '.monaco-editor:visible .view-lines');
      return { click: async () => calls.push('surface-click') };
    },
  };
  const page = {
    keyboard: {
      press: async (key) => calls.push(key),
      insertText: async (text) => calls.push(['insert', text]),
    },
  };
  await appendNativeEditorText(page, file, 'saved performance 0', 'darwin');
  assert.deepEqual(calls, [
    'surface-click',
    'Meta+End',
    'Enter',
    ['insert', 'saved performance 0'],
  ]);
  calls.length = 0;
  await appendNativeEditorText(page, file, 'saved performance 1', 'win32');
  assert.deepEqual(calls, [
    'surface-click',
    'Control+End',
    'Enter',
    ['insert', 'saved performance 1'],
  ]);
});

test('AX diagnostics only opt out for actual supported host OFF, not unknown or ON states', () => {
  assert.equal(
    terminalAxDiagnosticRequired({ supported: true, enabled: false }),
    false,
  );
  assert.equal(
    terminalAxDiagnosticRequired({ supported: true, enabled: true }),
    true,
  );
  assert.equal(
    terminalAxDiagnosticRequired({ supported: false, enabled: false }),
    true,
  );
  assert.equal(terminalAxDiagnosticRequired(null), true);
  assert.equal(terminalAxDiagnosticRequired({ supported: true }), true);
});

test('paste feedback requires actual trusted clipboard bytes and records no original text', async () => {
  for (const [text, trusted] of [
    ['original', false],
    ['different', true],
  ]) {
    const r = renderer();
    r.install({
      clipboardText: 'original',
      selector: '.session-title',
      text: 'target conversation',
    });
    const rejected = assert.rejects(
      r.window.__circleNativePerfPending,
      /trusted system paste/,
    );
    r.paste(text, trusted);
    await rejected;
    assert.equal(
      r.window.__circleNativePerfClipboardObservation.trusted,
      trusted,
    );
    assert.equal(
      'text' in r.window.__circleNativePerfClipboardObservation,
      false,
    );
  }
  const r = renderer();
  let chips = [];
  r.document.querySelectorAll = (selector) =>
    selector === '.attachment-strip .file-chip button' ? chips : [];
  r.install({
    clipboardAttachment: 'pasted original',
    clipboardText: 'original',
    selector: '.session-title',
    text: 'target conversation',
  });
  r.paste('original', true);
  let finished = false;
  r.window.__circleNativePerfPending.then(() => (finished = true));
  r.frame();
  r.frame();
  await Promise.resolve();
  assert.equal(
    finished,
    false,
    'paste cannot finish before its actual attachment chip is visible',
  );
  chips = [
    {
      // The library's chip lays the name out in two boxes: its button carries the name whole
      textContent: 'pastedoriginal',
      getAttribute: (name) =>
        name === 'aria-label' ? 'pasted original' : null,
      closest: () => null,
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
    },
  ];
  r.frame();
  r.frame();
  await r.window.__circleNativePerfPending;
  assert.deepEqual(
    JSON.parse(JSON.stringify(r.window.__circleNativePerfClipboardObservation)),
    { trusted: true, exact: true, characters: 8 },
  );
});

/** A message row of the fake transcript, movable between frames. */
function row(id, top, height = 80) {
  const box = { top, height };
  return {
    box,
    dataset: { messageId: id },
    closest: () => null,
    getBoundingClientRect: () => ({
      width: 500,
      height: box.height,
      top: box.top,
      bottom: box.top + box.height,
    }),
  };
}
/** Whether the promise has settled by now, and with what. */
async function outcome(promise) {
  let seen = { settled: false };
  promise.then(
    (value) => (seen = { settled: true, value }),
    (error) => (seen = { settled: true, error }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return seen;
}

test('the reading anchor is taken when the transcript has stopped moving, not when it first shows', async () => {
  const r = renderer();
  // The list stands by estimated heights: the row above is not laid out yet
  const above = row('message-above', 40, 0);
  const below = row('message-below', 130);
  r.transcript.querySelectorAll = () => [above, below];
  assert.equal(r.anchor().id, 'message-below');
  const reading = r.settled({ frames: 4, quietMs: 100, timeoutMs: 5000 });
  r.frame();
  r.frame();
  assert.equal((await outcome(reading)).settled, false);
  // The rows are measured and the list corrects itself: the row above is the one in view
  above.box.height = 80;
  below.box.top = 140;
  // Seen the same in four frames after the first, 64 ms in all: not yet still for 100 ms
  for (let frame = 0; frame < 5; frame++) r.frame();
  assert.equal((await outcome(reading)).settled, false);
  for (let frame = 0; frame < 2; frame++) r.frame();
  assert.equal((await outcome(reading)).settled, false);
  r.frame();
  const seen = await outcome(reading);
  assert.equal(seen.settled, true);
  // The reading comes from the renderer's own context: compared by its fields
  assert.deepEqual(
    { ...seen.value },
    { id: 'message-above', offset: -60, scrollTop: 500 },
  );
  // On a machine whose frames are long, time alone does not make a reading a settled one
  const slow = renderer();
  const only = row('message-only', 110);
  slow.transcript.querySelectorAll = () => [only];
  const late = slow.settled({ frames: 4, quietMs: 100, timeoutMs: 5000 });
  for (let frame = 0; frame < 3; frame++) {
    slow.advance(200);
    slow.frame();
  }
  assert.equal((await outcome(late)).settled, false);
  slow.frame();
  assert.equal((await outcome(late)).settled, true);
});

test('a transcript that never stops moving is read at the deadline, and one that never shows fails there', async () => {
  const r = renderer();
  const moving = row('message-moving', 110);
  r.transcript.querySelectorAll = () => [moving];
  const reading = r.settled({ frames: 4, quietMs: 100, timeoutMs: 160 });
  for (let frame = 0; frame < 9; frame++) {
    moving.box.top += 3;
    r.frame();
  }
  assert.equal((await outcome(reading)).settled, false);
  moving.box.top += 3;
  r.frame();
  const seen = await outcome(reading);
  assert.equal(seen.settled, true);
  assert.equal(seen.value.id, 'message-moving');
  assert.equal(seen.value.offset, 110 + 30 - 100);
  // Nothing in view at all: the wait ends with the reason
  const empty = renderer();
  empty.transcript.querySelectorAll = () => [];
  const none = empty.settled({ frames: 4, quietMs: 100, timeoutMs: 48 });
  for (let frame = 0; frame < 3; frame++) empty.frame();
  const failed = await outcome(none);
  assert.equal(failed.settled, true);
  assert.match(
    String(failed.error),
    /no visible message for scroll continuity/,
  );
});
