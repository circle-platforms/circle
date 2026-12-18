import { writeFile } from 'node:fs/promises';

// What decides where typed keys were lost when a PTY never receives them (#702): how many
// bytes the window received, began to write, wrote, failed or dropped, where the keyboard
// was, and what the main process says of the shell. Counts and metadata only: what was
// typed may be a password, and never leaves this process or reaches a file.

/** Starts recording the window's input steps for every terminal: counts and reasons. */
export function installPtyInputRecorder(page) {
  return page.evaluate(() => {
    window.__journeyTerminalInput = [];
    window.__circleNativeTerminalInput = (record) => {
      const records = window.__journeyTerminalInput;
      if (records.length < 10000) records.push(record);
    };
  });
}

/**
 * Everything the terminal printed, read page by page from its first event until the
 * log says there is no more: a long log does not hide what came after one page. The
 * text stays in this process.
 */
export async function readTerminalText(query, id, limit = 512) {
  let afterSequence = 0;
  let text = '';
  for (;;) {
    const replay = await query('terminal', 'replay', {
      id,
      afterSequence,
      limit,
    });
    for (const event of replay.events) {
      if (event.kind === 'data' && event.data) text += event.data;
      afterSequence = Math.max(afterSequence, event.sequence);
    }
    if (!replay.hasMore) return text;
    if (!replay.events.length)
      throw Error(`terminal ${id} replay has more but returned nothing`);
  }
}

const RECORD_KEYS = ['terminal', 'phase', 'bytes', 'reason', 'at'];
const SNAPSHOT_KEYS = [
  'id',
  'epoch',
  'status',
  'kind',
  'pid',
  'cols',
  'rows',
  'lastSequence',
  'exitCode',
  'signal',
  'exitReason',
  'startedAt',
  'exitedAt',
];
const pick = (value, keys) =>
  Object.fromEntries(
    keys
      .filter((key) => value?.[key] !== undefined)
      .map((key) => [key, value[key]]),
  );

/** Where the keyboard is and what the window's input path did for one terminal. */
function collectInPage(id) {
  const active = document.activeElement;
  const path = [];
  for (
    let node = active;
    node && node !== document.documentElement;
    node = node.parentElement
  )
    path.push(
      node.tagName.toLowerCase() +
        (node.id ? `#${node.id}` : '') +
        [...node.classList]
          .slice(0, 3)
          .map((name) => `.${name}`)
          .join(''),
    );
  const surface = document.getElementById(`terminal-${id}`);
  return {
    documentHasFocus: document.hasFocus(),
    activeElement: path,
    keyboardInTerminal: !!active?.closest(`#terminal-${id}`),
    xtermFocused: !!surface?.querySelector('.xterm.focus'),
    screenReaderMode: !!surface?.querySelector('.xterm-accessibility'),
    surfaceHidden: surface ? surface.hidden : null,
    errorBanner: !!surface?.querySelector('.native-terminal-error'),
    openMenus: document.querySelectorAll('[role="menu"]').length,
    openDialogs: document.querySelectorAll('[role="dialog"]').length,
    records: (window.__journeyTerminalInput ?? []).filter(
      (record) => record.terminal === id,
    ),
  };
}

/** Writes the evidence for one terminal to file, and returns it. */
export async function writePtyInputEvidence({ page, query, terminalId, file }) {
  const window = await page
    .evaluate(collectInPage, terminalId)
    .catch((error) => ({ unavailable: String(error) }));
  const records = (window.records ?? []).map((record) =>
    pick(record, RECORD_KEYS),
  );
  const bytes = {};
  for (const record of records)
    bytes[record.phase] = (bytes[record.phase] ?? 0) + record.bytes;
  const shell = await query('terminal', 'list')
    .then((items) => items.find((item) => item.id === terminalId))
    .catch((error) => ({ unavailable: String(error) }));
  const evidence = {
    terminalId,
    window: {
      ...pick(window, [
        'unavailable',
        'documentHasFocus',
        'activeElement',
        'keyboardInTerminal',
        'xtermFocused',
        'screenReaderMode',
        'surfaceHidden',
        'errorBanner',
        'openMenus',
        'openDialogs',
      ]),
      // Bytes per step: received but never write-start is lost in the window; write-done
      // means the main process accepted the write for the PTY.
      bytes,
      records,
    },
    main: pick(shell, ['unavailable', ...SNAPSHOT_KEYS]),
  };
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n');
  return evidence;
}
