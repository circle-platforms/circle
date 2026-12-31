// Adapter for stateful TUI input, history, rendering, layout, and setup rows.
import { execFile } from 'node:child_process';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type PathLike,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import xterm from '@xterm/headless';
import {
  cardRows,
  dialogRows,
  forgetCard,
  type DialogState,
} from '../../../src/ink/components/dialog_card.js';
import { markdownRows } from '../../../src/ink/components/markdown_renderer.js';
import { Picker } from '../../../src/ink/components/picker.js';
import {
  PlanPanel,
  planRows,
  planStart,
} from '../../../src/ink/components/plan_panel.js';
import { InputParser } from '../../../src/ink/parse_keypress.js';
import { ScreenRenderer } from '../../../src/ink/screen.js';
import { stringWidth, stripAnsi, wrap } from '../../../src/ink/string_width.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
  type Palette,
} from '../../../src/ink/theme.js';
import { recordExternalImports } from '../../../src/project_choices.js';
import { defaultRunOptions } from '../../../src/run_options.js';
import { AgentRuntime, type RuntimeOptions } from '../../../src/runtime.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.js';
import { loadProfiles, saveProfiles } from '../../../src/terminal/profiles.js';
import { TerminalSessions } from '../../../src/terminal/sessions.js';
import type { TerminalTransport } from '../../../src/terminal/transport.js';
import { ScriptedModel } from '../../../src/testing.js';
import type { Todo } from '../../../src/tools.js';
import { InputHistory } from '../../../src/tui/input_history.js';
import {
  renderScreen,
  transcriptRows,
  type ScreenState,
} from '../../../src/tui/render.js';
import { SessionApp } from '../../../src/tui/session_app.js';
import { SetupFlow } from '../../../src/tui/setup_flow.js';
import { displayPath } from '../../../src/tui/status_rows.js';
import {
  SETTLE_MS,
  settleTerminalInput,
} from '../../../src/tui/terminal_write.js';
import { TurnStatus } from '../../../src/tui/turn_status.js';
import { WelcomeState } from '../../../src/tui/welcome_state.js';
import { emptyUsage, type Message } from '../../../src/types.js';

function withScratch<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function withScratchAsync<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function baseScreen(draft = '', draftCursor = 0): ScreenState {
  return {
    messages: [],
    notices: [],
    welcome: [],
    draft,
    draftCursor,
    model: 'model-x',
    workspace: '/project/app',
    version: '1.0.0',
    busy: false,
    waiting: false,
    planMode: false,
    autoMode: false,
    todos: [],
    showThinking: true,
    showTools: false,
    streaming: '',
    thinking: '',
    usage: emptyUsage(),
    flash: '',
    started: Date.now(),
    scroll: 0,
    hiddenTurns: 0,
  };
}

function lampsOf(rows: string[]): string[] {
  const names: Record<string, string> = {
    '33': 'running',
    '32': 'ok',
    '31': 'error',
    '36': 'wait',
  };
  const found: string[] = [];
  for (const row of rows) {
    for (const match of row.matchAll(/((?:\x1b\[[0-9;]*m)+)●/g)) {
      const params = [...match[1]!.matchAll(/\x1b\[([0-9;]*)m/g)].flatMap(
        (sgr) => sgr[1]!.split(';'),
      );
      const plain: string[] = [];
      for (let i = 0; i < params.length; i++) {
        if (params[i] === '38' || params[i] === '48') {
          i += params[i + 1] === '2' ? 4 : 2;
          continue;
        }
        plain.push(params[i]!);
      }
      const colour = plain.filter((param) => names[param]).at(-1);
      if (colour) found.push(names[colour]!);
    }
  }
  return found;
}

const quietTransport = (): TerminalTransport => ({
  onData: () => {},
  onEnd: () => {},
  write: () => {},
  resize: () => {},
  close: () => {},
});

const PALETTES: Palette[] = [
  buildPalette(...DEFAULT_DARK),
  buildPalette(...DEFAULT_LIGHT),
];

function turnEvent(
  kind: string,
  payload: Record<string, unknown> = {},
  usage?: Record<string, number>,
): Parameters<TurnStatus['apply']>[0] {
  return {
    kind,
    payload,
    tags: {},
    run_id: '',
    parent_run_id: null,
    seq: 0,
    ts: '',
    ...(usage ? { usage } : {}),
  } as unknown as Parameters<TurnStatus['apply']>[0];
}

async function runCase(
  input: { case: string; [key: string]: unknown },
  repo: string,
): Promise<unknown> {
  switch (input.case) {
    case 'card_wrap_cached_until_answered': {
      const originalPalette = palette();
      const originalSegment = Intl.Segmenter.prototype.segment;
      let laidOut = 0;
      const line =
        '{' +
        Array.from({ length: 1500 }, (_, i) => `"key_${i}":"第 ${i} 项"`).join(
          ', ',
        ) +
        '}';
      const dialog: DialogState = {
        title: 'write_file',
        body: '',
        lines: [{ text: line }],
        tint: 'write_bg',
        options: ['yes', 'edit', 'no'],
        focus: 0,
      };
      try {
        dialogRows(dialog, 100, 24);
        Intl.Segmenter.prototype.segment = function (
          this: Intl.Segmenter,
          text: string,
        ) {
          laidOut += text.length;
          return originalSegment.call(this, text);
        };
        const repaintRows = dialogRows(dialog, 100, 24);
        const repaintLaidOut = laidOut;
        const firstLine = stripAnsi(repaintRows.join('\n'));
        const keptForPalettes: boolean[] = [];
        const widthOk61: boolean[] = [];
        const tailPresent: boolean[] = [];
        for (const colours of PALETTES) {
          setPalette(colours);
          const kept = dialogRows(dialog, 100, 400);
          const rows61 = dialogRows(dialog, 61, 400);
          widthOk61.push(rows61.every((row) => stringWidth(row) === 61));
          const again = dialogRows(dialog, 100, 400);
          keptForPalettes.push(
            JSON.stringify(again) === JSON.stringify(kept) &&
              kept.some((r) => r.includes(colours.write_bg.slice(2, -1))),
          );
          const joined = kept
            .map((row) => stripAnsi(row).slice(1, -1).trim())
            .join('');
          tailPresent.push(
            joined.replaceAll(' ', '').includes('"key_1499":"第1499项"}'),
          );
        }
        const secretA = cardRows(
          { ...dialog, lines: [{ text: 'token abc-123' }] },
          60,
        )
          .map(stripAnsi)
          .join('\n');
        const secretB = cardRows(
          { ...dialog, lines: [{ text: 'token API_KEY' }] },
          60,
        )
          .map(stripAnsi)
          .join('\n');
        dialogRows(dialog, 100, 400);
        forgetCard();
        laidOut = 0;
        dialogRows(dialog, 100, 400);
        return {
          hasKey0: firstLine.includes('"key_0":"第 0 项"'),
          hasOverflowMarker: /… \+\d+ lines/.test(firstLine),
          repaintCached: repaintLaidOut < line.length / 2,
          keptForPalettes,
          widthOk61,
          tailPresent,
          cardRefreshesText:
            secretA.includes('token abc-123') &&
            secretB.includes('token API_KEY') &&
            !secretB.includes('abc-123'),
          reWrappedAfterForget: laidOut >= line.length,
        };
      } finally {
        Intl.Segmenter.prototype.segment = originalSegment;
        setPalette(originalPalette);
        forgetCard();
      }
    }

    case 'card_colours_only_shown_rows': {
      const originalPalette = palette();
      let resets = 0;
      setPalette({
        ...originalPalette,
        get reset() {
          resets++;
          return originalPalette.reset;
        },
      });
      try {
        const body = Array.from({ length: 2000 }, (_, i) => `row ${i}`).join(
          '\n',
        );
        const rows = cardRows(
          { title: 'write_file', body, options: ['yes', 'no'], focus: 0 },
          60,
          20,
        ).map((row) => stripAnsi(row).trim());
        return {
          rowCount: rows.length,
          hasRow14: rows.includes('row 14'),
          hasOverflow: rows.includes('… +1985 lines'),
          lowResetReads: resets < 100,
        };
      } finally {
        setPalette(originalPalette);
      }
    }

    case 'input_history_merge':
      return withScratchAsync('circle-row-hist-', async (dir) => {
        const path = join(dir, 'history');
        const a = new InputHistory(path);
        a.add('A first');
        const b = new InputHistory(path);
        b.add('B second');
        a.add('A third');
        const instanceItems = new InputHistory(path).items;

        const procPath = join(dir, 'proc-history');
        const modUrl = pathToFileURL(
          join(repo, 'src/tui/input_history.ts'),
        ).href;
        const script = `
          import { InputHistory } from ${JSON.stringify(modUrl)};
          import { setTimeout as sleep } from 'node:timers/promises';
          const history = new InputHistory(process.argv[1]);
          for (let index = 0; index < 20; index++) {
            const entry = process.argv[2] + ' ' + index;
            if (!history.add(entry)) throw new Error('add failed: ' + entry);
            await sleep(1);
          }
        `;
        await Promise.all(
          ['A', 'B', 'C'].map((prefix) =>
            promisify(execFile)(process.execPath, [
              '--import',
              'tsx',
              '--input-type=module',
              '-e',
              script,
              procPath,
              prefix,
            ]),
          ),
        );
        const actual = new InputHistory(procPath).items;
        const unique = new Set(actual).size === actual.length;
        const orderedPerWriter = ['A', 'B', 'C'].every((prefix) => {
          const mine = actual.filter((entry) => entry.startsWith(prefix + ' '));
          const want = Array.from({ length: 20 }, (_, i) => `${prefix} ${i}`);
          return JSON.stringify(mine) === JSON.stringify(want);
        });
        return {
          instanceItems,
          processCount: actual.length,
          unique,
          orderedPerWriter,
        };
      });

    case 'input_history_permission_retry':
      return withScratch('circle-row-hist-perm-', (dir) => {
        const path = join(dir, 'history');
        const history = new InputHistory(path);
        history.add('A first');
        const realRename = fs.renameSync;
        const realRead = fs.readFileSync;
        const realNow = Date.now;
        const frozenNow = realNow();
        let denied = true;
        let refused = 0;
        const restoreRename = () => {
          fs.renameSync = realRename;
          fs.readFileSync = realRead;
          Date.now = realNow;
          syncBuiltinESMExports();
        };
        try {
          fs.renameSync = (source: PathLike, target: PathLike) => {
            if (target === path && denied) {
              refused++;
              throw Object.assign(new Error('history is read-only'), {
                code: 'EACCES',
              });
            }
            return realRename(source, target);
          };
          syncBuiltinESMExports();
          history.add('A pending');
          history.add('A pending');
          const pendingUp = history.up('A draft');
          const pendingDown = history.down();
          const savedWhileDenied = new InputHistory(path).items;
          denied = false;
          new InputHistory(path).add('B second');
          history.add('A third');
          const mergedAfterAllow = new InputHistory(path).items;

          // Single transient refusal on readFileSync and renameSync
          const transientResults: Record<string, string[]> = {};
          for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
            const p = join(dir, `t-rename-${code}`);
            new InputHistory(p).add('first');
            const w = new InputHistory(p);
            new InputHistory(p).add('peer');
            let failed = 0;
            Date.now = () => frozenNow;
            fs.renameSync = (source: PathLike, target: PathLike) => {
              if (target === p && failed++ === 0)
                throw Object.assign(new Error(`injected ${code}`), { code });
              return realRename(source, target);
            };
            syncBuiltinESMExports();
            w.add('retried');
            transientResults[code] = new InputHistory(p).items;
          }
          const rp = join(dir, 't-read-EACCES');
          new InputHistory(rp).add('first');
          const rw = new InputHistory(rp);
          new InputHistory(rp).add('peer');
          let readFailed = 0;
          fs.renameSync = realRename;
          fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
            if (args[0] === rp && readFailed++ === 0)
              throw Object.assign(new Error('injected EACCES'), {
                code: 'EACCES',
              });
            return realRead(...args);
          }) as typeof fs.readFileSync;
          syncBuiltinESMExports();
          rw.add('retried');
          transientResults.readEACCES = new InputHistory(rp).items;

          return {
            retriedWhileDenied: refused > 2,
            pendingUp,
            pendingDown,
            savedWhileDenied,
            mergedAfterAllow,
            transientResults,
          };
        } finally {
          restoreRename();
        }
      });

    case 'input_parser_esc_and_alt': {
      const feedKeys = (chunks: string[]) => {
        const parser = new InputParser();
        return chunks.flatMap((chunk) =>
          parser
            .feed(chunk)
            .map((ev) => (ev.type === 'key' ? ev.key : ev.type)),
        );
      };
      return {
        escThenQuick: feedKeys(['\x1b', 'quick']),
        altV: feedKeys(['\x1bv']),
        keypadEnter: feedKeys(['\x1bOM']),
        kittyEnter: feedKeys(['\x1b[13u']),
        kittyEnterMod1: feedKeys(['\x1b[13;1u']),
        kittyEsc: feedKeys(['\x1b[27u']),
        kittyEscMod1: feedKeys(['\x1b[27;1u']),
        altUp: feedKeys(['\x1b\x1b[A']),
        altDown: feedKeys(['\x1b\x1bOB']),
        altPageUp: feedKeys(['\x1b\x1b[5~']),
        altShiftRight: feedKeys(['\x1b\x1b[1;2C']),
        splitAltUp: feedKeys(['\x1b\x1b[', 'A']),
        escThenUp: feedKeys(['\x1b', '\x1b[A']),
      };
    }

    case 'input_parser_kitty_csi_u': {
      const parser = new InputParser();
      return {
        ctrlC: parser.feed('\x1b[99;5u'),
        ctrlU: parser.feed('\x1b[117;5u'),
        enterPress: parser.feed('\x1b[13;1:1u'),
        ctrlCRelease: parser.feed('\x1b[99;5:3u'),
        ignored: [
          '\x1b[57441;2u',
          '\x1b[57442;5u',
          '\x1b[57443;3u',
          '\x1b[57444;9u',
          '\x1b[57358;65u',
          '\x1b[55296;1u',
          '\x1b[133;1u',
          '\x1b[983040;1u',
          '\x1b[99;257u',
          '\x1b[13;9u',
          '\x1b[99;9u',
          '\x1b[127;9u',
          '\x1b[27;9u',
        ].flatMap((seq) => parser.feed(seq)),
        capsCtrlC: parser.feed('\x1b[99;69u'),
        numEnter: parser.feed('\x1b[13;129u'),
        shiftedUpper: parser.feed('\x1b[99:67;2u'),
        shiftAscii: parser.feed('\x1b[97;2u'),
        shiftedBang: parser.feed('\x1b[49:33;2u'),
        baseLayoutCtrlQ: parser.feed('\x1b[1081::113;5u'),
      };
    }

    case 'lamps_idle_vs_running': {
      const originalPalette = palette();
      try {
        const plan: Todo[] = [
          { content: 'All 7 batches done', status: 'completed' },
          { content: 'Final report per batch', status: 'in_progress' },
          { content: 'Archive', status: 'pending' },
        ];
        const callReply = (id: string, call: string): Message => ({
          id,
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: call, name: 'read_file', args: { file_path: 'a' } },
          ],
        });
        const orphanMessages: Message[] = [
          { id: 'u1', role: 'user', content: 'one' },
          callReply('a1', 'lost'),
          { id: 'u2', role: 'user', content: 'two' },
          callReply('a2', 'now'),
        ];
        const results = PALETTES.map((p) => {
          setPalette(p);
          const finished: ScreenState = {
            ...baseScreen(),
            todos: plan.slice(0, 2),
            messages: [
              { id: 'u', role: 'user', content: 'compile the 7 batches' },
              {
                id: 'a',
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'w',
                    name: 'write_todos',
                    args: { todos: plan.slice(0, 2) },
                  },
                ],
              },
              { id: 't', role: 'tool', tool_call_id: 'w', content: 'ok' },
              {
                id: 'r',
                role: 'assistant',
                content: 'Final report: 90/95 pass.',
              },
            ],
          };
          const rows = renderScreen(finished, 120, 30);
          const orphanState = { ...baseScreen(), messages: orphanMessages };
          return {
            planIdle: lampsOf(planRows(plan, 80, 0, 'idle')),
            planRunning: lampsOf(planRows(plan, 80, 0, 'running')),
            planWait: lampsOf(planRows(plan, 80, 0, 'wait')),
            screenHasPlan: rows.some((row) =>
              stripAnsi(row).includes('Plan 1/2'),
            ),
            screenHasRunning: lampsOf(rows).includes('running'),
            orphanIdle: lampsOf(transcriptRows(orphanState, 80)),
            orphanRunning: lampsOf(
              transcriptRows({ ...orphanState, busy: true }, 80),
            ),
            orphanWait: lampsOf(
              transcriptRows({ ...orphanState, busy: true, waiting: true }, 80),
            ),
          };
        });
        return { dark: results[0], light: results[1] };
      } finally {
        setPalette(originalPalette);
      }
    }

    case 'picker_search_memo': {
      const picker = new Picker(
        'sessions',
        [
          {
            key: 'a',
            label: 'Session A',
            search: 'Alpha text about pipelines',
          },
          { key: 'b', label: 'Session B', search: 'Beta text' },
          { key: 'c', label: 'Session C', meta: 'alpha', search: 'Gamma' },
        ],
        () => {},
        () => {},
      );
      for (const char of 'ALPH') picker.handle('', char);
      const first = picker.matches();
      const memoSameRef = picker.matches() === first;
      picker.handle('', ' ');
      picker.handle('', 'g');
      const second = picker.matches();
      return {
        firstKeys: first.map((item) => item.key),
        memoSameRef,
        secondKeys: second.map((item) => item.key),
        changedRef: second !== first,
      };
    }

    case 'picker_long_labels_lazy': {
      const originalSegment = Intl.Segmenter.prototype.segment;
      const answer = (id: number): string =>
        `${id} 结论 ` +
        '先改接口 then the callers 😀 '.repeat(300) +
        `tail-${id}`;
      let read = 0;
      const labelLen = answer(0).length;
      const items = Array.from({ length: 60 }, (_, id) => ({
        key: String(id),
        get label() {
          read++;
          return answer(id);
        },
        meta: `${id}m ago`,
        ...(id === 3 ? { current: true } : {}),
      }));
      const picker = new Picker(
        'answers',
        items,
        () => {},
        () => {},
      );
      let laidOut = 0;
      try {
        Intl.Segmenter.prototype.segment = function (
          this: Intl.Segmenter,
          text: string,
        ) {
          laidOut += text.length;
          return originalSegment.call(this, text);
        };
        const widths = [12, 81, 200].map((width) => {
          picker.rows(width, 10);
          laidOut = read = 0;
          picker.handle('down', '');
          const rows = picker.rows(width, 10).map(stripAnsi);
          return {
            width,
            lazyLayout: laidOut < labelLen * 2,
            fewReads: read < 20,
            exactWidths: rows.every((row) => stringWidth(row) === width),
            noLoneSurrogate: rows.every((row) => !/\p{Surrogate}/u.test(row)),
          };
        });
        for (const ch of 'tail-41') picker.handle('', ch);
        const searchKeys = picker.matches().map((item) => item.key);
        return { widths, searchKeys };
      } finally {
        Intl.Segmenter.prototype.segment = originalSegment;
      }
    }

    case 'request_render_coalesces':
      return withScratchAsync('circle-row-render-', async (root) => {
        const app = new SessionApp(root, root, defaultSettings());
        const ui = app as unknown as {
          screen: { render: () => void };
          renderTimer?: ReturnType<typeof setTimeout>;
          input: { close: () => void };
          repaint: () => void;
          requestRender: () => void;
        };
        let frames = 0;
        ui.screen.render = () => {
          frames++;
        };
        try {
          ui.repaint();
          const afterFirst = frames;
          for (let i = 0; i < 50; i++) ui.requestRender();
          await delay(60);
          const afterBurst = frames;
          ui.requestRender();
          ui.repaint();
          await delay(60);
          const afterSupersede = frames;
          return { afterFirst, afterBurst, afterSupersede };
        } finally {
          if (ui.renderTimer) clearTimeout(ui.renderTimer);
          ui.input.close();
        }
      });

    case 'plan_panel_scroll_and_rows': {
      const items: Todo[] = Array.from({ length: 12 }, (_, i) => ({
        content: `任务 ${i + 1}\nsecond line`,
        status: i < 6 ? 'completed' : i === 6 ? 'in_progress' : 'pending',
      }));
      const initialStart = planStart(items);
      const panel = new PlanPanel();
      panel.update(items);
      panel.scroll(2);
      const afterScroll2 = panel.start;
      panel.update(structuredClone(items));
      const afterSameUpdate = panel.start;
      panel.scroll(100);
      const afterScroll100 = panel.start;
      panel.follow();
      const afterFollow = panel.start;
      items[6]!.status = 'completed';
      items[7]!.status = 'in_progress';
      panel.update(items);
      const afterAdvance = panel.start;
      const widths = [24, 60, 100].map((width) => {
        const rows = planRows(items, width, panel.start);
        return {
          width,
          count: rows.length,
          exactWidth: rows.every((row) => stringWidth(row) === width),
          hasRange: stripAnsi(rows.at(-1)!).includes('6–10 / 12'),
          noNewline: rows.every((row) => !stripAnsi(row).includes('\n')),
        };
      });
      const allDone = items.map((item) => ({
        ...item,
        status: 'completed' as const,
      }));
      return {
        initialStart,
        afterScroll2,
        afterSameUpdate,
        afterScroll100,
        afterFollow,
        afterAdvance,
        widths,
        allDoneStart: planStart(allDone),
        allDoneHeader: stripAnsi(planRows(allDone, 60)[0]!).includes(
          'Plan 12/12',
        ),
      };
    }

    case 'plan_stays_above_card': {
      const state: ScreenState = {
        ...baseScreen(),
        waiting: true,
        planMode: true,
        todos: [
          { content: 'step one', status: 'completed' },
          { content: 'step two', status: 'in_progress' },
        ],
        dialog: {
          title: 'plan',
          body: 'Implement the completed plan?',
          options: ['implement plan', 'continue planning'],
          focus: 0,
        },
      };
      const rows = renderScreen(state, 60, 24).map(stripAnsi);
      const plan = rows.findIndex((row) => row.includes('Plan 1/2'));
      const card = rows.findIndex((row) =>
        row.includes('Implement the completed plan?'),
      );
      const cardTop = rows.findLastIndex((row) => row.startsWith('╭'));
      const lastPlanBottom = rows.filter((row) => row.startsWith('└')).at(-1);
      return {
        hasPlan: plan >= 0,
        hasCard: card >= 0,
        planAboveCard: plan >= 0 && card > plan,
        cardDirectlyBelowPlan:
          cardTop > 0 && rows[cardTop - 1] === lastPlanBottom,
      };
    }

    case 'setup_flow_stale_probe':
      return withScratchAsync('circle-row-probe-', async (dir) => {
        type ProbeFn = NonNullable<ConstructorParameters<typeof SetupFlow>[1]>;
        type Reply = Awaited<ReturnType<ProbeFn>>;
        const pendingProbes = new Map<string, (reply: Reply) => void>();
        const flow = new SetupFlow(
          dir,
          (url) =>
            new Promise<Reply>((resolve) => pendingProbes.set(url, resolve)),
        );
        const start = (path: string) => {
          flow.chooseProvider('custom');
          flow.submitUrl('http://127.0.0.1/' + path);
          flow.submitKey('fixture');
          return flow.runProbe();
        };
        const pending = start('old');
        const latest = start('new');
        pendingProbes.get('http://127.0.0.1/old')!({
          protocol: 'openai',
          base_url: 'http://127.0.0.1/old',
          models: ['old-model'],
          status: 'discovered',
          inferred: false,
          detail: '',
        });
        await pending;
        const stepAfterOld = flow.step;
        const modelsAfterOld = [...flow.models];
        pendingProbes.get('http://127.0.0.1/new')!({
          protocol: 'openai',
          base_url: 'http://127.0.0.1/new',
          models: ['new-model'],
          status: 'discovered',
          inferred: false,
          detail: '',
        });
        await latest;
        return {
          stepAfterOld,
          modelsAfterOld,
          modelsAfterNew: [...flow.models],
          baseUrlAfterNew: flow.baseUrl,
        };
      });

    case 'run_settings_ephemeral':
      return withScratchAsync('circle-row-settings-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'ws');
        mkdirSync(home, { recursive: true });
        mkdirSync(join(workspace, '.circle'), { recursive: true });
        let saved = defaultSettings();
        saved.initialized = true;
        saved.auth.base_url = 'http://127.0.0.1:9/v1';
        saved.auth.model = 'saved-model';
        saved.theme = 'dark';
        saved.allowed_commands = ['npm *'];
        saved = trustFolder(saved, workspace);
        saveSettings(saved, home);
        writeFileSync(
          join(workspace, '.circle', 'settings.json'),
          JSON.stringify({
            model: 'project-model',
            theme: 'light',
            hide_thinking: true,
            default_thinking: 'low',
            allowed_commands: ['git *'],
          }),
        );
        const app = new SessionApp(workspace, home, loadSettings(home));
        const ui = app as unknown as {
          screen: { render: () => void };
          flashTimer?: ReturnType<typeof setTimeout>;
          input: { close: () => void };
        };
        ui.screen.render = () => {};
        let runtime: AgentRuntime | undefined;
        try {
          app.applyRunSettings('flag-model');
          const runState = {
            model: app.settings.auth.model,
            stateModel: app.state.model,
            theme: app.settings.theme,
            defaultThinking: app.settings.default_thinking,
            showThinking: app.state.showThinking,
            allowedCommands: [...app.settings.allowed_commands],
          };
          runtime = new AgentRuntime({
            workspace,
            home,
            userHome: home,
            instructionCeiling: root,
            settings: app.settings,
            model: new ScriptedModel(),
            modelOverride: 'flag-model',
            headless: true,
          });
          app.runtime = runtime;
          await app.command('themes', 'auto');
          await app.command('trust', '');
          const file = loadSettings(home);
          return {
            runState,
            savedAfterThemeAndTrust: {
              theme: file.theme,
              model: file.auth.model,
              hideThinking: file.hide_thinking,
              defaultThinking: file.default_thinking,
              allowedCommands: [...file.allowed_commands],
            },
          };
        } finally {
          await runtime?.close();
          if (ui.flashTimer) clearTimeout(ui.flashTimer);
          ui.input.close();
        }
      });

    case 'screen_erase_before_write': {
      const writes: string[] = [];
      const screen = new ScreenRenderer((text) => writes.push(text));
      const row = 'x'.repeat(160);
      screen.render([row], { row: 1, col: 5 });
      return {
        writeCount: writes.length,
        exactMatch: writes[0] === `\x1b[1;1H\x1b[K${row}\x1b[1;5H\x1b[?25h`,
      };
    }

    case 'screen_cursor_hidden_while_scrolling': {
      const height = 24;
      const terminal = new xterm.Terminal({
        cols: 80,
        rows: height,
        allowProposedApi: true,
      });
      try {
        const story = Array.from({ length: 200 }, (_, index) =>
          ` line ${index} `.padEnd(20 + (index % 50), '·'),
        );
        const cell = { row: height - 1, col: 10 };
        const astray: string[] = [];
        let step = 0;
        let sent = '';
        let shown = false;
        let seen = 0;
        const screen = new ScreenRenderer((frame) => {
          for (const char of frame) {
            sent = (sent + char).slice(-6);
            if (sent === '\x1b[?25h') shown = true;
            if (sent === '\x1b[?25l') shown = false;
            if (!shown) {
              terminal.write(char);
              continue;
            }
            const during = step;
            terminal.write(char, () => {
              seen++;
              const { cursorX, cursorY } = terminal.buffer.active;
              if (cursorY + 1 !== cell.row || cursorX + 1 !== cell.col)
                astray.push(`step ${during}: ${cursorY + 1};${cursorX + 1}`);
            });
          }
        });
        for (; step < 24; step++) {
          const at = Math.min(step * 3, 48);
          if (step === 10) screen.invalidate();
          screen.render(
            [
              ...story.slice(at, at + height - 3),
              `busy ${step}`,
              '│ › hello │',
              '',
            ],
            cell,
          );
        }
        await new Promise<void>((done) => terminal.write('', done));
        return { astrayCount: astray.length, seenAtLeast24: seen >= 24 };
      } finally {
        terminal.dispose();
      }
    }

    case 'screen_cursor_park_and_composer': {
      const cursor: { value?: { row: number; col: number } } = {};
      const rows = renderScreen(baseScreen('hello', 2), 40, 24, cursor);
      const line = cursor.value ? stripAnsi(rows[cursor.value.row - 1]!) : '';
      const writes: string[] = [];
      const screen = new ScreenRenderer((text) => writes.push(text));
      screen.render(['a'], { row: 1, col: 5 });
      screen.render(['a'], { row: 1, col: 5 });
      const countAfterSame = writes.length;
      screen.render(['a'], { row: 1, col: 7 });
      screen.render(['b'], { row: 1, col: 7 });
      screen.render(['b'], undefined);
      return {
        composerLineHasCaret: line.includes('he▏llo'),
        composerColMatches: cursor.value?.col === line.indexOf('▏') + 1,
        parkedInitial: writes[0]?.endsWith('\x1b[1;5H\x1b[?25h'),
        countAfterSame,
        movedWrite: writes[1],
        reparkedAfterChange: writes[2]?.endsWith('\x1b[1;7H\x1b[?25h'),
        hiddenWithoutCell: writes[3],
      };
    }

    case 'welcome_instruction_excludes_and_links':
      return withScratchAsync('circle-row-welcome-', async (root) => {
        const home = join(root, 'home');
        const folder = join(root, 'folder');
        mkdirSync(home, { recursive: true });
        mkdirSync(folder, { recursive: true });
        const write = (path: string, text: string): void => {
          mkdirSync(join(path, '..'), { recursive: true });
          writeFileSync(path, text);
        };
        const rule = (name: string): string => join('.claude', 'rules', name);
        const settings = trustFolder(defaultSettings(), folder);
        const welcome = new WelcomeState(folder);
        const rowOf = (runtime?: AgentRuntime): string[] =>
          welcome
            .info({
              version: '1',
              settings: runtime?.options.settings ?? settings,
              ...(runtime ? { runtime } : {}),
              connected: runtime !== undefined,
              trusted: true,
            })
            .items.find((item) => item.kind === 'instructions')
            ?.text.split(', ')
            .map((p) => p.replaceAll('\\', '/')) ?? [];
        const openRuntime = (
          options: Partial<RuntimeOptions> = {},
        ): AgentRuntime =>
          new AgentRuntime({
            workspace: folder,
            home,
            userHome: home,
            instructionCeiling: root,
            settings: structuredClone(settings),
            model: new ScriptedModel([
              { message: { id: 'a', role: 'assistant', content: 'ok' } },
            ]),
            headless: true,
            ...options,
          });
        let runtime: AgentRuntime | undefined;
        let without: AgentRuntime | undefined;
        try {
          write(join(folder, 'AGENTS.md'), 'shared');
          write(join(folder, 'CLAUDE.md'), 'for another program');
          write(join(folder, 'MEMORY.md'), '# Memory\n\n- a note\n');
          write(
            join(folder, rule('api.md')),
            '---\npaths: "src/api/**"\n---\napi',
          );
          write(join(folder, rule('style.md')), 'style');
          const allFiles = rowOf();
          settings.instructionExcludes = ['**/CLAUDE.md', '**/rules/a*.md'];
          const excludedBeforeLoad = rowOf();
          settings.instructionExcludes = ['**/CLAUDE.md'];
          runtime = openRuntime();
          const loadedBeforeRun = rowOf(runtime);
          await runtime.harness.run('hello');
          write(join(folder, 'CLAUDE.local.md'), 'on this machine');
          runtime.refreshPrompt();
          const afterRefreshOnly = rowOf(runtime);
          runtime.reloadInstructions();
          const afterReload = rowOf(runtime);
          without = openRuntime({
            run: { ...defaultRunOptions(), no_context_files: true },
          });
          const noContextFiles = rowOf(without);

          // Symlinked instruction file and rules folder inside linkParent
          const linkParent = join(root, 'link-parent');
          const linkFolder = join(linkParent, 'folder');
          mkdirSync(join(linkParent, 'standards'), { recursive: true });
          mkdirSync(join(linkFolder, '.claude', 'rules'), { recursive: true });
          write(join(linkParent, 'AGENTS.md'), 'parent agents');
          write(join(linkParent, 'standards', 'review.md'), 'review');
          const shared = join('.claude', 'rules', 'shared');
          let linkCheck: Record<string, unknown> = { skipped: true };
          try {
            symlinkSync(
              join(linkParent, 'AGENTS.md'),
              join(linkFolder, 'AGENTS.md'),
            );
            symlinkSync(
              join(linkParent, 'standards'),
              join(linkFolder, shared),
            );
            const linkWelcome = new WelcomeState(linkFolder);
            const linkSettings = trustFolder(defaultSettings(), linkFolder);
            const linkRow = (rt?: AgentRuntime): string[] =>
              linkWelcome
                .info({
                  version: '1',
                  settings: rt?.options.settings ?? linkSettings,
                  ...(rt ? { runtime: rt } : {}),
                  connected: rt !== undefined,
                  trusted: true,
                })
                .items.find((item) => item.kind === 'instructions')
                ?.text.split(', ') ?? [];
            const fileDisp = displayPath(join(linkFolder, 'AGENTS.md'));
            const rulesDisp = displayPath(join(linkFolder, shared) + sep);
            const linkBefore = linkRow();
            const rt1 = new AgentRuntime({
              workspace: linkFolder,
              home,
              userHome: home,
              instructionCeiling: root,
              settings: structuredClone(linkSettings),
              model: new ScriptedModel([]),
              headless: true,
            });
            try {
              const linkUnapproved = linkRow(rt1);
              recordExternalImports(linkSettings, linkFolder, true);
              const rt2 = new AgentRuntime({
                workspace: linkFolder,
                home,
                userHome: home,
                instructionCeiling: root,
                settings: structuredClone(linkSettings),
                model: new ScriptedModel([]),
                headless: true,
              });
              try {
                const linkApproved = linkRow(rt2);
                linkCheck = {
                  beforeMatches:
                    JSON.stringify(linkBefore) ===
                    JSON.stringify([fileDisp, rulesDisp]),
                  unapprovedMatches:
                    JSON.stringify(linkUnapproved) ===
                    JSON.stringify([fileDisp]),
                  approvedMatches:
                    JSON.stringify(linkApproved) ===
                    JSON.stringify([fileDisp, rulesDisp]),
                };
              } finally {
                await rt2.close();
              }
            } finally {
              await rt1.close();
            }
          } catch {
            linkCheck = { skipped: true };
          }
          return {
            allFiles,
            excludedBeforeLoad,
            loadedBeforeRun,
            afterRefreshOnly,
            afterReload,
            noContextFiles,
            linkCheck,
          };
        } finally {
          await runtime?.close();
          await without?.close();
        }
      });

    case 'turn_status_negative_cost': {
      const last = () => 'final';
      const priced = (amount: number) => ({
        message: { id: 'm', cost: { currency: 'USD', amount } },
      });
      const credited = new TurnStatus(() => 0.35);
      credited.apply(turnEvent('run_start'), last);
      credited.apply(
        turnEvent('llm_end', priced(0.02), { output_tokens: 1 }),
        last,
      );
      credited.apply(
        turnEvent('llm_end', priced(-0.0182), { output_tokens: 1 }),
        last,
      );
      credited.apply(turnEvent('run_end'), last);

      const onlyCredit = new TurnStatus(() => 0.35);
      onlyCredit.apply(turnEvent('run_start'), last);
      onlyCredit.apply(
        turnEvent('llm_end', priced(-0.0182), { output_tokens: 162 }),
        last,
      );
      onlyCredit.apply(turnEvent('run_end'), last);
      return {
        creditedCost: credited.usage.final?.cost,
        onlyCreditCost: onlyCredit.usage.final?.cost,
      };
    }

    case 'turn_status_local_tools_syncing': {
      const status = new TurnStatus(() => 0);
      status.apply(
        turnEvent('info', { local_tools_syncing: ['hub'] }),
        () => undefined,
        1000,
      );
      const state = {
        ...baseScreen(),
        busy: true,
      };
      status.fill(state);
      const during = state.busyLocalTools;
      const screen = stripAnsi(renderScreen(state, 120, 24).join('\n'));
      status.apply(
        turnEvent('info', { local_tools_syncing: [] }),
        () => undefined,
        1100,
      );
      status.fill(state);
      return {
        during,
        screenMentionsHub: screen.includes('reading local tools from hub'),
        after: state.busyLocalTools ?? null,
      };
    }

    case 'settle_terminal_input': {
      const input1 = new PassThrough();
      const asked: string[] = [];
      const answered = await settleTerminalInput(input1, {
        write: (text: string) => {
          asked.push(text);
          input1.write(
            '\x1b]10;rgb:2a2a/2424/2222\x07\x1b]11;rgb:f5f5/f0f0/f0f0\x07\x1b[?62;',
          );
          input1.write('22c');
        },
      });
      const listenersAfterAnswer = input1.listenerCount('data');

      // Deterministic timeout case without wall-clock sleep.
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      let scheduledMs = -1;
      let fired: (() => void) | undefined;
      const input2 = new PassThrough();
      let answeredTimeout: boolean;
      try {
        globalThis.setTimeout = ((fn: () => void, ms?: number) => {
          scheduledMs = ms ?? 0;
          fired = fn;
          return { ref() {}, unref() {} } as unknown as ReturnType<
            typeof setTimeout
          >;
        }) as typeof setTimeout;
        globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
        const pending = settleTerminalInput(input2, { write: () => {} });
        fired?.();
        answeredTimeout = await pending;
      } finally {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
      }
      return {
        answered,
        asked,
        listenersAfterAnswer,
        scheduledMs,
        expectedSettleMs: SETTLE_MS,
        answeredTimeout,
        listenersAfterTimeout: input2.listenerCount('data'),
      };
    }

    case 'terminal_profile_save_preserves_fields':
      return withScratchAsync('circle-row-profile-', async (dir) => {
        const path = join(dir, 'terminal-sessions.json');
        saveProfiles(path, [
          {
            name: 'lab85',
            transport: 'ssh',
            host: '192.0.2.85',
            port: 22,
            user: 'admin',
            passwordSecret: 'DEV_85_PASS',
            cols: 132,
            rows: 50,
            destructiveWords: ['factory default', 'zeroize'],
          },
        ]);
        const sessions = new TerminalSessions({
          connectors: {
            ssh: async () => ({ transport: quietTransport() }),
            telnet: async () => ({ transport: quietTransport() }),
          },
          profiles: () => loadProfiles(path),
          save: (list) => saveProfiles(path, list),
          secret: (name) => (name === 'DEV_85_PASS' ? 'the-device-pass' : ''),
          keyFile: (p) => p,
          onChange: () => {},
        });
        try {
          const saved = await sessions.request(
            'c1',
            'profile-save',
            {
              name: 'lab85',
              transport: 'ssh',
              host: '192.0.2.99:2222',
              user: 'operator',
              password_secret: 'DEV_85_PASS',
            },
            new AbortController().signal,
            true,
          );
          const [profile] = loadProfiles(path);
          return {
            message: saved.text,
            host: profile?.host,
            port: profile?.port,
            user: profile?.user,
            destructiveWords: profile?.destructiveWords,
            cols: profile?.cols,
            rows: profile?.rows,
          };
        } finally {
          await sessions.close();
        }
      });

    case 'wrap_indented_cjk_terminates': {
      const checks: boolean[] = [];
      for (const text of ['（括号）', '中，文', '甲。乙。']) {
        for (const indent of [77, 78, 79, 80, 120]) {
          const rows = wrap(' '.repeat(indent) + text, 80);
          checks.push(
            rows.join('').replaceAll(' ', '') === text &&
              rows.length <= text.length,
          );
        }
      }
      const fenced = markdownRows('```\n' + ' '.repeat(80) + '（括号）\n```')
        .map(stripAnsi)
        .join('\n');
      return {
        allTerminatedAndPreserved: checks.every(Boolean),
        caseCount: checks.length,
        fencedContainsChar: fenced.includes('括'),
      };
    }

    case 'markdown_formulas_and_rule': {
      const source = [
        '误差 $\\sigma^2 = \\frac{a}{2b}$，\\(x \\le y\\)，见[^1]。<br>按 <kbd>Ctrl</kbd>，从 $5 到 $10，`$a_b$`',
        '',
        '| 项 | 值 |',
        '|---|---|',
        '| a | $|x|$ |',
        '',
        '读不懂的 $\\foo{x}$',
        '一段话',
        '---',
        '后文',
        '',
        '[^1]: 脚注内容。',
      ].join('\n');
      const text = markdownRows(source, 60).map(stripAnsi).join('\n');
      const setextRaw = markdownRows('一段话\n---').join('\n');
      return {
        formulaLineOk:
          /^误差 σ² = a\/\(2b\)，x ≤ y，见\[1\]。\n按 Ctrl，从 \$5 到 \$10，\$a_b\$$/m.test(
            text,
          ),
        tablePipeOk: /│ a +│ \|x\| +│/.test(text),
        unknownFormulaAndRuleOk:
          /^读不懂的 \$\\foo\{x\}\$\n一段话\n\n─+\n\n后文$/m.test(text),
        footnoteOk: /\n\[1\] 脚注内容。$/.test(text),
        paragraphNotBoldHeading: !/\x1b\[1m/.test(setextRaw),
      };
    }

    default:
      throw new Error(`unknown tui-input case: ${input.case}`);
  }
}

export async function run(
  input: unknown,
  row: { repo: string },
): Promise<unknown> {
  return runCase(input as { case: string }, row.repo);
}
