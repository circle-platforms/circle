import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readTerminalText,
  writePtyInputEvidence,
} from './helpers/pty-input-evidence.mjs';

// The evidence a lost-stdin failure leaves (#702) carries counts and metadata, never
// what was typed or printed, and the PTY oracle reads the whole log, not its first page.

/** A terminal log of `count` data events, served in pages as the main process does. */
const replayQuery = (count) => {
  const events = Array.from({ length: count }, (_, index) => ({
    terminalId: 'terminal-1',
    sequence: index + 1,
    kind: 'data',
    data:
      index === count - 1
        ? 'JOURNEY_ECHO:native-input\r\n'
        : `line ${index}\r\n`,
  }));
  const pages = [];
  const query = async (service, method, params) => {
    assert.equal(service, 'terminal');
    assert.equal(method, 'replay');
    pages.push(params.afterSequence);
    const after = events.filter(
      (event) => event.sequence > params.afterSequence,
    );
    const page = after.slice(0, params.limit);
    return {
      events: page,
      nextSequence: page.at(-1)?.sequence ?? params.afterSequence,
      hasMore: after.length > page.length,
      snapshot: {},
    };
  };
  return { query, pages };
};

test('the PTY oracle reads past the first 512 events', async () => {
  const { query, pages } = replayQuery(1300);
  const text = await readTerminalText(query, 'terminal-1');
  assert.ok(text.includes('JOURNEY_ECHO:native-input'));
  assert.ok(text.includes('line 600\r\n'));
  assert.deepEqual(pages, [0, 512, 1024]);
});

test('a log that says it has more but returns nothing fails instead of looping', async () => {
  await assert.rejects(
    readTerminalText(
      async () => ({
        events: [],
        nextSequence: 0,
        hasMore: true,
        snapshot: {},
      }),
      'terminal-1',
    ),
    /has more but returned nothing/,
  );
});

test('the evidence file holds counts and metadata, never typed or printed text', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'circle-pty-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'pty-input-evidence.json');
  const secret = 'hunter2-typed-secret';
  // What the window's collector would return, with text it must not pass on.
  const page = {
    evaluate: async (_collect, id) => ({
      documentHasFocus: true,
      activeElement: ['textarea.xterm-helper-textarea', `div#terminal-${id}`],
      keyboardInTerminal: true,
      xtermFocused: true,
      screenReaderMode: true,
      surfaceHidden: false,
      errorBanner: false,
      openMenus: 0,
      openDialogs: 0,
      typed: secret,
      records: [
        { terminal: id, phase: 'received', bytes: 13, at: 1, data: secret },
        { terminal: id, phase: 'write-start', bytes: 13, at: 2 },
        { terminal: id, phase: 'write-done', bytes: 13, at: 3 },
        { terminal: id, phase: 'received', bytes: 13, at: 4 },
        {
          terminal: id,
          phase: 'dropped',
          bytes: 13,
          reason: 'terminal is not running',
          at: 5,
        },
      ],
    }),
  };
  const query = async (service, method) => {
    assert.deepEqual([service, method], ['terminal', 'list']);
    return [
      {
        id: 'terminal-1',
        epoch: 'e',
        status: 'running',
        pid: 4242,
        lastSequence: 9,
        cwd: '/synthetic/workspace',
        command: { file: 'sh', args: ['-c', secret] },
        label: secret,
      },
    ];
  };
  const evidence = await writePtyInputEvidence({
    page,
    query,
    terminalId: 'terminal-1',
    file,
  });
  const written = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(written), evidence);
  assert.ok(!written.includes(secret), 'no typed or printed text');
  assert.ok(!written.includes('/synthetic/workspace'));
  assert.deepEqual(evidence.window.bytes, {
    received: 26,
    'write-start': 13,
    'write-done': 13,
    dropped: 13,
  });
  assert.equal(
    evidence.window.records.at(-1).reason,
    'terminal is not running',
  );
  assert.deepEqual(evidence.main, {
    id: 'terminal-1',
    epoch: 'e',
    status: 'running',
    pid: 4242,
    lastSequence: 9,
  });
});

test('evidence is still written when the window or the main process cannot answer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'circle-pty-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'evidence.json');
  const evidence = await writePtyInputEvidence({
    page: { evaluate: async () => Promise.reject(Error('renderer gone')) },
    query: async () => Promise.reject(Error('runtime gone')),
    terminalId: 'terminal-1',
    file,
  });
  assert.equal(evidence.window.unavailable, 'Error: renderer gone');
  assert.equal(evidence.main.unavailable, 'Error: runtime gone');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), evidence);
});
