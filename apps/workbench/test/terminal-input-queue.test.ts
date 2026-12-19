// What the person types into a shell reaches its PTY once, in order, with one write in
// flight, whichever screen of the terminal writes it; what cannot reach it is recorded
// and reported, and nothing is kept to be written later (#702). The writer is a fake
// whose writes the test settles itself: no clock, no timers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodePaste,
  KeystrokeMarks,
  TerminalInputQueue,
  terminalInputQueue,
  type TerminalInputItem,
  type TerminalInputRecord,
  type TerminalInputWriter,
} from '../src/model/terminal-input.ts';

/** Lets every settled write's continuation run. Microtasks only. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

type Pending = {
  item: TerminalInputItem;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

/** Every write any fake writer of one test makes, and how many are in flight at once. */
function host() {
  const written: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const writer = (
    name: string,
    {
      blocked,
      manual = false,
    }: { blocked?: () => string | undefined; manual?: boolean } = {},
  ) => {
    const pending: Pending[] = [];
    const errors: Array<{ item: TerminalInputItem; phase: string }> = [];
    const value: TerminalInputWriter = {
      blocked: () => blocked?.(),
      write: (item) => {
        inFlight++;
        mostInFlight = Math.max(mostInFlight, inFlight);
        return new Promise<void>((resolve, reject) => {
          const entry: Pending = {
            item,
            resolve: () => {
              inFlight--;
              if (item.kind === 'data') written.push(item.data);
              else written.push(`[paste ${item.text}]`);
              resolve();
            },
            reject: (reason) => {
              inFlight--;
              reject(reason);
            },
          };
          pending.push(entry);
          if (!manual) queueMicrotask(() => entry.resolve());
        });
      },
      onError: (_reason, item, phase) => errors.push({ item, phase }),
    };
    return { name, value, pending, errors };
  };
  return {
    writer,
    written,
    mostInFlight: () => mostInFlight,
  };
}

test('(a) keys typed while a write is in flight go out next, joined, in order', async () => {
  const pty = host();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
  });
  const screen = pty.writer('screen', { manual: true });
  queue.attach(screen.value);
  queue.receive({ kind: 'data', data: 'prin' });
  assert.equal(screen.pending.length, 1, 'the first keys are written at once');
  const rest = "tf 'JOURNEY_INPUT? '; read answer\r";
  queue.receive({ kind: 'data', data: rest });
  queue.receive({ kind: 'data', data: 'native-input\r' });
  assert.equal(screen.pending.length, 1, 'one write in flight');
  assert.equal(queue.pending, 1, 'the later keys wait as one write');
  screen.pending[0]!.resolve();
  await settle();
  assert.equal(screen.pending.length, 2);
  assert.deepEqual(screen.pending[1]!.item, {
    kind: 'data',
    data: rest + 'native-input\r',
  });
  screen.pending[1]!.resolve();
  await settle();
  assert.equal(pty.written.join(''), 'prin' + rest + 'native-input\r');
  assert.equal(pty.mostInFlight(), 1);
  assert.deepEqual(
    records.map((record) => record.phase),
    [
      'received',
      'write-start',
      'received',
      'received',
      'write-done',
      'write-start',
      'write-done',
    ],
  );
  // Counts only: no record carries what was typed.
  for (const record of records)
    assert.deepEqual(Object.keys(record).sort(), [
      'bytes',
      'phase',
      'terminal',
    ]);
  assert.equal(records[0]!.bytes, 4);
});

test('(b) a screen that goes while its write is in flight hands the rest on: each byte once, in order', async () => {
  const pty = host();
  let next: ReturnType<typeof pty.writer> | undefined;
  let detachFirst = () => {};
  let swapped = false;
  const queue = new TerminalInputQueue('terminal-1', {
    // A fault at the start of the first write: its screen is replaced mid-flight.
    onPhase: (record) => {
      if (record.phase !== 'write-start' || swapped) return;
      swapped = true;
      detachFirst();
      next = pty.writer('second', { manual: true });
      queue.attach(next.value);
    },
  });
  const first = pty.writer('first', { manual: true });
  detachFirst = queue.attach(first.value);
  queue.receive({ kind: 'data', data: 'echo ' });
  // The screen attached at the start of the write sends it.
  assert.equal(first.pending.length, 0);
  assert.equal(next!.pending.length, 1);
  queue.receive({ kind: 'data', data: 'one\r' });
  queue.receive({ kind: 'data', data: 'echo two\r' });
  // A third screen arrives while that write is in flight: it waits its turn.
  const third = pty.writer('third', { manual: true });
  queue.attach(third.value);
  assert.equal(third.pending.length, 0, 'never two writes at once');
  next!.pending[0]!.resolve();
  await settle();
  assert.equal(next!.pending.length, 1, 'a replaced screen writes no more');
  assert.equal(third.pending.length, 1);
  third.pending[0]!.resolve();
  await settle();
  assert.equal(pty.written.join(''), 'echo one\recho two\r');
  assert.equal(pty.mostInFlight(), 1);
});

test('a screen that goes writes what it took at once, and a later screen never writes it', async () => {
  const pty = host();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
  });
  const first = pty.writer('first', { manual: true });
  const detach = queue.attach(first.value);
  queue.receive({ kind: 'data', data: 'ls' });
  queue.receive({ kind: 'paste', text: 'pasted' });
  queue.receive({ kind: 'data', data: ' -la\r' });
  // Its screen goes (a retry, the tab pushed out of the panel) with a write in flight.
  detach();
  first.pending[0]!.resolve();
  await settle();
  // It goes on writing, by the terminal's id, without waiting for another screen.
  assert.equal(first.pending.length, 2);
  first.pending[1]!.resolve();
  await settle();
  first.pending[2]!.resolve();
  await settle();
  assert.deepEqual(pty.written, ['ls', '[paste pasted]', ' -la\r']);
  assert.equal(queue.pending, 0);
  assert.equal(queue.attached, false, 'it lets go once nothing is left');
  // A screen shown later writes only what is typed into it.
  const later = pty.writer('later');
  queue.attach(later.value);
  queue.receive({ kind: 'data', data: 'pwd\r' });
  await settle();
  assert.deepEqual(pty.written, ['ls', '[paste pasted]', ' -la\r', 'pwd\r']);
  assert.equal(
    records.filter((record) => record.phase === 'write-done').length,
    4,
  );
});

test('a paste written after its screen went is encoded as xterm would, with the last mode', () => {
  assert.equal(encodePaste('a\nb\r\nc', false), 'a\rb\rc');
  assert.equal(
    encodePaste('cd /tmp/project\n', true),
    '\x1b[200~cd /tmp/project\r\x1b[201~',
  );
});

test('(c) a failed write is reported with its keys, and later keys still go out in order', async () => {
  const pty = host();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
  });
  const screen = pty.writer('screen', { manual: true });
  queue.attach(screen.value);
  queue.receive({ kind: 'data', data: 'a' });
  queue.receive({ kind: 'data', data: 'bc' });
  screen.pending[0]!.resolve();
  await settle();
  queue.receive({ kind: 'data', data: 'd' });
  screen.pending[1]!.reject(new Error('terminal write failed'));
  await settle();
  assert.deepEqual(screen.errors, [
    { item: { kind: 'data', data: 'bc' }, phase: 'write-failed' },
  ]);
  screen.pending[2]!.resolve();
  await settle();
  assert.equal(pty.written.join(''), 'ad');
  const failed = records.find((record) => record.phase === 'write-failed');
  assert.deepEqual(failed, {
    terminal: 'terminal-1',
    phase: 'write-failed',
    bytes: 2,
    reason: 'terminal write failed',
  });
});

test('(d) keys for a shell that has exited are recorded and reported as dropped, not written', async () => {
  const pty = host();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
  });
  let status = 'running';
  const screen = pty.writer('screen', {
    blocked: () =>
      status === 'running' ? undefined : 'terminal is not running',
  });
  queue.attach(screen.value);
  queue.receive({ kind: 'data', data: 'exit\r' });
  await settle();
  status = 'exited';
  queue.receive({ kind: 'data', data: 'ls\r' });
  await settle();
  assert.equal(pty.written.join(''), 'exit\r');
  assert.deepEqual(records.at(-1), {
    terminal: 'terminal-1',
    phase: 'dropped',
    bytes: 3,
    reason: 'terminal is not running',
  });
  assert.deepEqual(screen.errors, [
    { item: { kind: 'data', data: 'ls\r' }, phase: 'dropped' },
  ]);
});

test('(e) a key the claim typed and the same key typed again are both written', async () => {
  const pty = host();
  const queue = new TerminalInputQueue('terminal-1');
  queue.attach(pty.writer('screen').value);
  const marks = new KeystrokeMarks();
  // What the screen does with xterm's data for a keystroke.
  const fromXterm = (keystroke: object, data: string) => {
    if (!marks.typed(keystroke)) queue.receive({ kind: 'data', data });
  };
  // The claim types the first l from the message box and marks that keystroke.
  const first = {};
  marks.mark(first);
  queue.receive({ kind: 'data', data: 'l' });
  // The person types l again, now into xterm: a keystroke of its own.
  fromXterm({}, 'l');
  // Were xterm ever to see the claimed keystroke too, it is not written twice.
  fromXterm(first, 'l');
  await settle();
  assert.equal(pty.written.join(''), 'll');
});

test('an observer that throws changes nothing that reaches the shell', async () => {
  const pty = host();
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: () => {
      throw Error('observer failure');
    },
  });
  queue.attach(pty.writer('screen').value);
  queue.receive({ kind: 'data', data: 'pwd\r' });
  await settle();
  assert.equal(pty.written.join(''), 'pwd\r');
});

test('every screen of one terminal shares its queue, which is let go once idle', async () => {
  const pty = host();
  const one = terminalInputQueue('A', 'terminal-9', 'epoch-1');
  assert.equal(terminalInputQueue('A', 'terminal-9', 'epoch-1'), one);
  assert.notEqual(terminalInputQueue('A', 'terminal-9', 'epoch-2'), one);
  const screen = pty.writer('screen', { manual: true });
  const detach = one.attach(screen.value);
  one.receive({ kind: 'data', data: 'x' });
  one.receive({ kind: 'data', data: 'y' });
  detach();
  // While the gone screen still writes, its terminal's next screen shares the queue
  // and writes after it.
  assert.equal(terminalInputQueue('A', 'terminal-9', 'epoch-1'), one);
  screen.pending[0]!.resolve();
  await settle();
  screen.pending[1]!.resolve();
  await settle();
  assert.equal(pty.written.join(''), 'xy');
  assert.notEqual(
    terminalInputQueue('A', 'terminal-9', 'epoch-1'),
    one,
    'a queue with nothing left to write and no screen is let go',
  );
});

/** A clock whose looks the test runs itself: no real wait. */
const manualClock = () => {
  const due: Array<{ run: () => void; cancelled: boolean }> = [];
  return {
    clock: {
      schedule: (run: () => void) => {
        const entry = { run, cancelled: false };
        due.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
    /** The bound passes for every write still in flight. */
    elapse: () => {
      for (const entry of due.splice(0)) if (!entry.cancelled) entry.run();
    },
  };
};

test('keys behind a write that does not finish in time are dropped, not written when it ends', async () => {
  const pty = host();
  const time = manualClock();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
    clock: time.clock,
  });
  const screen = pty.writer('screen', { manual: true });
  queue.attach(screen.value);
  queue.receive({ kind: 'data', data: 'a' });
  queue.receive({ kind: 'data', data: 'bc' });
  time.elapse();
  // Keys typed while it is still stuck are not kept either.
  queue.receive({ kind: 'data', data: 'd' });
  assert.deepEqual(
    records
      .filter((record) => record.phase === 'dropped')
      .map(({ bytes, reason }) => ({ bytes, reason })),
    [
      { bytes: 2, reason: 'the write before did not finish' },
      { bytes: 1, reason: 'the write before did not finish' },
    ],
  );
  assert.deepEqual(
    screen.errors.map(({ phase }) => phase),
    ['dropped', 'dropped'],
  );
  // The stuck write ends at last: what was dropped stays dropped, and later keys flow.
  screen.pending[0]!.resolve();
  await settle();
  queue.receive({ kind: 'data', data: 'e' });
  await settle();
  screen.pending[1]!.resolve();
  await settle();
  assert.deepEqual(pty.written, ['a', 'e']);
});

test('a write the shell can no longer take, and the keys behind it, are dropped with the reason', async () => {
  const pty = host();
  const records: TerminalInputRecord[] = [];
  const queue = new TerminalInputQueue('terminal-1', {
    onPhase: (record) => records.push(record),
    clock: manualClock().clock,
  });
  const screen = pty.writer('screen', { manual: true });
  queue.attach(screen.value);
  queue.receive({ kind: 'data', data: 'a' });
  queue.receive({ kind: 'data', data: 'bc' });
  // The shell was restarted or closed while the write was on its way.
  screen.pending[0]!.reject(new Error('terminal is not running'));
  await settle();
  assert.equal(screen.pending.length, 1, 'nothing more is written to it');
  assert.deepEqual(
    records
      .filter((record) => record.phase !== 'received')
      .map(({ phase, bytes, reason }) => ({ phase, bytes, reason })),
    [
      { phase: 'write-start', bytes: 1, reason: undefined },
      { phase: 'dropped', bytes: 1, reason: 'terminal is not running' },
      { phase: 'dropped', bytes: 2, reason: 'terminal is not running' },
    ],
  );
  assert.deepEqual(
    screen.errors.map(({ phase }) => phase),
    ['dropped', 'dropped'],
  );
});
