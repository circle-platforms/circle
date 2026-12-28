import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildPalette,
  contrastRatio,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  GRADIENT_STOPS,
  gradientAt,
  palette,
  rgbToHex,
  setPalette,
  type Palette,
} from '../src/ink/theme.js';
import { ThemeWatch } from '../src/ink/theme_watch.js';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import { frameElapsed, loopFrame } from '../src/ink/components/loop_frame.js';
import {
  LOGO_MIN_WIDTH,
  logoCellsFor,
  logoRows,
  welcomeRows,
  type WelcomeInfo,
} from '../src/ink/components/welcome.js';
import {
  renderScreen,
  transcriptRows,
  type ScreenState,
} from '../src/tui/render.js';
import { thinkingRows } from '../src/tui/tool_rows.js';
import {
  BUSY_VERBS,
  busyLabel,
  displayPath,
  footerRow,
  headerRows,
  pickBusyVerb,
  windowTitle,
} from '../src/tui/status_rows.js';
import { agentRows, jobRows, stripHeader } from '../src/tui/strip_rows.js';
import { TurnStatus } from '../src/tui/turn_status.js';
import { lastVisibleReply, WelcomeState } from '../src/tui/welcome_state.js';
import { SessionApp } from '../src/tui/session_app.js';
import { AgentRuntime, type RuntimeOptions } from '../src/runtime.js';
import { defaultRunOptions } from '../src/run_options.js';
import { recordExternalImports } from '../src/project_choices.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { emptyUsage, type Message } from '../src/types.js';
import type { Job } from '../src/jobs.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

const PALETTES: [string, Palette][] = [
  ['dark', buildPalette(...DEFAULT_DARK)],
  ['light', buildPalette(...DEFAULT_LIGHT)],
];
function screen(): ScreenState {
  return {
    messages: [],
    notices: [],
    welcome: [],
    draft: '',
    draftCursor: 0,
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
// Every colour in `text` must be one the palette or the rainbow makes.
function coloursFrom(p: Palette, text: string, extra: string[] = []): void {
  const allowed = new Set(
    [
      p.text,
      p.dim,
      p.faint,
      p.em,
      p.green,
      p.yellow,
      p.red,
      p.blue,
      p.reason,
      p.reason_dim,
      p.muted_strike,
      p.reset,
      ...extra,
    ]
      .flatMap((sgr) => [...sgr.matchAll(/\x1b\[([\d;]*)m/g)])
      .map((match) => match[1]),
  );
  for (const [, params] of text.matchAll(/\x1b\[([\d;]*)m/g)) {
    // A joined code (background and foreground in one) is checked part by part.
    const parts = params!.split(';');
    for (let index = 0; index < parts.length; index++) {
      const code = parts[index]!;
      if (code === '38' || code === '48') {
        const value = parts.slice(index, index + 5).join(';');
        index += 4;
        const bg = [
          p.panel_bg,
          p.sel_bg,
          p.read_bg,
          p.write_bg,
          p.think_bg,
          p.agent_bg,
        ].map((sgr) => sgr.slice(2, -1));
        assert.ok(
          allowed.has(value) || bg.includes(value),
          `colour ${value} is not from the palette`,
        );
      }
    }
  }
}

test('the header shows thinking depth and branch, hands off to the welcome block and is empty while setup or trust asks', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const [row, blank] = headerRows(
      {
        version: '1.0.0',
        model: 'step-3.7-flash',
        depth: 'high',
        workspace: '/project/app',
        branch: 'main',
      },
      100,
    );
    assert.equal(blank, '');
    assert.equal(
      stripAnsi(row!),
      ' circle 1.0.0 · step-3.7-flash • high · /project/app (main)',
    );
    assert.ok(row!.startsWith(p.dim));
    // An unknown depth is not shown; the folder is cut from the left on a narrow screen.
    const narrow = stripAnsi(
      headerRows(
        {
          version: '1',
          model: 'm',
          depth: 'off',
          workspace: '/projects/some/deeply/nested/folder/app',
        },
        40,
      )[0]!,
    );
    assert.ok(!narrow.includes('•'));
    assert.match(narrow, /^ circle 1 · m · …[^ ]*folder\/app$/);
    for (const handedOff of [{ gate: true }, { welcomeInView: true }])
      assert.deepEqual(
        headerRows(
          { version: '1', model: 'm', workspace: '/w', ...handedOff },
          80,
        ),
        ['', ''],
      );
  }
  // On the screen: while the welcome is in view the row is empty, and the one key hint is
  // at the right of the footer; once the welcome scrolled away the header says who and where.
  setPalette(PALETTES[0]![1]);
  const state = screen();
  state.thinkingDepth = 'medium';
  state.branch = 'feature';
  state.welcome = welcomeRows(90, welcomeInfo());
  const home = renderScreen(state, 90, 40).map(stripAnsi);
  let top = home[0]!;
  assert.equal(top.trim(), '');
  assert.equal(home.at(-1)!.trim(), '? for shortcuts');
  state.messages = Array.from({ length: 30 }, (_, index) => ({
    id: String(index),
    role: index % 2 ? ('assistant' as const) : ('user' as const),
    content: `message ${index}`,
  }));
  top = stripAnsi(renderScreen(state, 90, 40)[0]!);
  assert.match(
    top,
    /circle 1\.0\.0 · model-x • medium · \/project\/app \(feature\)/,
  );
  state.gate = true;
  assert.equal(stripAnsi(renderScreen(state, 90, 40)[0]!).trim(), '');
});

test('the busy word is a verb from the list with the turn time and written tokens, and the rainbow travels round the frame', () => {
  assert.equal(
    pickBusyVerb(() => 0),
    'Thinking',
  );
  assert.equal(
    pickBusyVerb(() => 0.99),
    'Examining',
  );
  assert.deepEqual(
    new Set(Array.from({ length: 50 }, (_, i) => pickBusyVerb(() => i / 50))),
    new Set(BUSY_VERBS),
  );
  assert.equal(
    busyLabel('Pondering', 12.44, 1900),
    'Pondering… · 12s · ↓ 1.9k',
  );
  assert.equal(busyLabel('Brewing', 75, 12), 'Brewing… · 1m 15s · ↓ 12');
  for (const [name, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.busy = true;
    state.busyVerb = 'Pondering';
    state.busyTokens = 1900;
    state.started = Date.now() - 12_400;
    const rows = renderScreen(state, 80, 20);
    const top = rows.find((row) => stripAnsi(row).startsWith('╭'))!;
    assert.match(stripAnsi(top), /^╭──Pondering… · 12s · ↓ 1\.9k─+╮ *$/);
    assert.ok(!rows.some((row) => stripAnsi(row).includes('Brewing')));
    // Each cell is coloured by its place on the perimeter plus the flow: one colour per cell,
    // a slow sweep, the same gradient on the edges and the label.
    const frame = loopFrame(30, { elapsed: 2, label: 'Busy' });
    const colours = [
      ...frame.top.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g),
    ].map((match) =>
      rgbToHex([Number(match[1]), Number(match[2]), Number(match[3])]),
    );
    assert.equal(colours.length, 30);
    const perimeter = 2 * 31;
    colours.forEach((colour, index) =>
      assert.equal(
        colour,
        rgbToHex(gradientAt(p.rainbow_stops, index / perimeter + 0.24)),
      ),
    );
    const later = loopFrame(30, { elapsed: 4, label: 'Busy' });
    assert.notEqual(later.top, frame.top);
    // The rainbow moves on its beat: a draw between two beats, for a piece of the stream, gives the same frame.
    assert.equal(frameElapsed(2.0801), frameElapsed(2.2399));
    assert.notEqual(frameElapsed(2.2399), frameElapsed(2.2401));
    // Stops are used as they are on a dark background and darkened just enough on a light one.
    p.rainbow_stops.forEach(([, rgb], index) => {
      const own = GRADIENT_STOPS[index]![1];
      if (name === 'dark') assert.deepEqual(rgb, own);
      else
        assert.ok(
          contrastRatio(rgbToHex(rgb), p.bg_hex) >= 3 ||
            rgbToHex(rgb) !== rgbToHex(own),
        );
    });
    // Still frames: faint when idle, a card's yellow, and the mode word in its own colour.
    const idle = loopFrame(30, { mode: 'read-only', modeSgr: p.green });
    assert.ok(idle.top.startsWith(p.faint + '╭'));
    assert.ok(idle.bottom.includes(p.green + ' read-only '));
    assert.ok(!idle.top.includes('38;2;8;148;255'));
    assert.ok(loopFrame(30, { border: p.yellow }).left.startsWith(p.yellow));
    // Outside the frame (which the sweep above checks) every colour is the palette's.
    coloursFrom(
      p,
      rows.filter((row) => !/^[╭│╰]/.test(stripAnsi(row))).join('\n'),
    );
  }
});

test('a notice is drawn by the marker it opens with: your command, a lamp that waits or is lit, a failure', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.notices = [
      '› /hub 192.0.2.10',
      "◌ MCP Hub · waiting for sign-in in the browser\n/mcp shows the page's address if no browser opened",
      '● MCP Hub signed in · 2 tools',
      '● MCP Hub · Test environments connected · 3 tools',
      'Read-only off',
      '✖ No extension named nothing-here',
    ];
    const rows = transcriptRows(state, 80);
    // Lamps that follow one another are one block; every other notice is a block of its own
    assert.deepEqual(
      rows.map((row) => stripAnsi(row).trimEnd()),
      [
        ' › /hub 192.0.2.10',
        '',
        ' ● MCP Hub · waiting for sign-in in the browser',
        "   /mcp shows the page's address if no browser opened",
        ' ● MCP Hub signed in · 2 tools',
        ' ● MCP Hub · Test environments connected · 3 tools',
        '',
        '   Read-only off',
        '',
        ' ✖ No extension named nothing-here',
        '',
      ],
    );
    // Your command reads as your words do; a lamp that waits is the colour of one that waits for you
    assert.ok(rows[0]!.includes(p.blue + '›'));
    assert.ok(rows[0]!.includes(p.em + '/hub 192.0.2.10'));
    assert.ok(rows[2]!.includes(p.blue + '●'));
    assert.ok(rows[4]!.includes(p.green + '●'));
    for (const lamp of [2, 3, 4, 5]) assert.ok(rows[lamp]!.includes(p.dim));
    assert.ok(rows[9]!.includes(p.red));
  }
});

test('the footer has no meters before anything was sent, and the one key hint at its right is the first to give way', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const idle = footerRow({ usage: emptyUsage() }, '', 80, [], true);
    assert.equal(stringWidth(idle), 80);
    assert.match(stripAnsi(idle), /^ +\? for shortcuts $/);
    assert.ok(idle.includes(p.faint + '? for shortcuts'));
    // Not asked for, there is none, and none on a screen narrower than 60 columns
    assert.equal(stripAnsi(footerRow({ usage: emptyUsage() }, '', 80)), ' ');
    assert.equal(
      stripAnsi(footerRow({ usage: emptyUsage() }, '', 59, [], true)),
      ' ',
    );
    const usage = {
      input_tokens: 36_600,
      output_tokens: 560,
      cache_read_tokens: 20_000,
    };
    assert.match(
      stripAnsi(footerRow({ usage }, '', 80, [], true)),
      /^ ↑ 36\.6k · ↓ 560 · cache 54\.6% +\? for shortcuts $/,
    );
    // Right of an extension's status, and gone before it where the two do not fit
    const status = [{ text: 'notes · tester', lamp: 'ok' as const }];
    const both = footerRow({ usage }, '', 80, status, true);
    assert.equal(stringWidth(both), 80);
    assert.match(stripAnsi(both), /● notes · tester {2}\? for shortcuts $/);
    const tight = stripAnsi(footerRow({ usage }, '', 62, status, true));
    assert.ok(
      tight.endsWith('● notes · tester ') && !tight.includes('shortcuts'),
      tight,
    );
    // A flash takes the right side
    const flashed = stripAnsi(footerRow({ usage }, 'Copied', 80, status, true));
    assert.ok(
      !flashed.includes('shortcuts') && flashed.trimEnd().endsWith('Copied'),
      flashed,
    );
  }
});

test('footer meters colour the context yellow from 70% and red from 90%, and a flash takes the right side', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const usage = {
      input_tokens: 36_600,
      output_tokens: 560,
      cache_read_tokens: 20_000,
    };
    const quiet = footerRow(
      { usage, contextInput: 69_000, contextWindow: 100_000 },
      '',
      100,
    );
    assert.ok(!quiet.includes(p.yellow) && !quiet.includes(p.red));
    const warm = footerRow(
      { usage, contextInput: 70_000, contextWindow: 100_000 },
      '',
      100,
    );
    assert.ok(warm.includes(p.yellow + 'ctx 70.0k/100.0k (70%)'));
    const full = footerRow(
      { usage, contextInput: 91_000, contextWindow: 100_000 },
      '',
      100,
    );
    assert.ok(full.includes(p.red + 'ctx 91.0k/100.0k (91%)'));
    assert.equal(
      stripAnsi(full),
      ' ↑ 36.6k · ↓ 560 · cache 54.6% · ctx 91.0k/100.0k (91%)',
    );
    const unknown = footerRow({ usage, contextInput: 91_000 }, '', 100);
    assert.match(stripAnsi(unknown), /ctx 91\.0k\/N\/A$/);
    const flashed = footerRow(
      { usage, contextInput: 91_000, contextWindow: 100_000 },
      'Copied',
      60,
    );
    assert.equal(stringWidth(flashed), 60);
    assert.match(stripAnsi(flashed), /^ ↑ 36\.6k.* Copied $/);
    assert.ok(!flashed.includes(p.red));
    const cramped = stripAnsi(
      footerRow(
        { usage, contextInput: 91_000, contextWindow: 100_000 },
        'cleared',
        24,
      ),
    );
    assert.equal(cramped.includes('cach'), false, cramped);
    assert.match(cramped, /cleared/);
    const omitted = stripAnsi(
      footerRow(
        {
          usage: {
            input_tokens: 1500,
            output_tokens: 42,
            cache_read_tokens: 0,
            cache_unreported_input: 1500,
          },
        },
        '',
        80,
      ),
    );
    assert.match(omitted, /cache N\/A/);
    assert.equal(omitted.includes('cache 0.0%'), false);
    const reportedZero = stripAnsi(
      footerRow(
        {
          usage: {
            input_tokens: 1500,
            output_tokens: 42,
            cache_read_tokens: 0,
          },
        },
        '',
        80,
      ),
    );
    assert.match(reportedZero, /cache 0\.0%/);
  }
  // Before the session is connected there are no meters.
  const state = screen();
  state.connected = false;
  assert.ok(
    !renderScreen(state, 80, 20).some((row) =>
      stripAnsi(row).includes('cache'),
    ),
  );
});

function job(id: string, title: string, kind: Job['kind'] = 'shell'): Job {
  return {
    id,
    kind,
    title,
    sessionId: 'session',
    status: 'running',
    reason: '',
    started: Date.now() - 72_000,
    outputPath: '/missing-output',
    virtualPath: `/background_jobs/${id}.log`,
    ...(kind === 'agent' ? { detail: 'reading files' } : {}),
  };
}

test('the strip sits under the footer: a header naming what is there, subagent rows, then at most four jobs', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.usage = { ...emptyUsage(), input_tokens: 1200, output_tokens: 80 };
    state.subagents = [
      {
        id: 'session-0001-abcdef12',
        name: 'explore',
        description: 'explore: find the tests',
        messages: [],
        state: 'running',
        started: Date.now() - 30_000,
        tokens: 3400,
      },
      {
        id: 'session-0002-99999999',
        name: 'general-purpose',
        description: 'general-purpose: fix it',
        messages: [],
        state: 'waiting',
        started: Date.now() - 5000,
        tokens: 10,
      },
    ];
    state.jobs = [
      job('j1', 'npm run dev'),
      job('j2', 'reviewer', 'agent'),
      ...['j3', 'j4', 'j5', 'j6'].map((id) => job(id, 'sleep 100')),
    ];
    for (const width of [40, 80, 120]) {
      const rows = renderScreen(state, width, 30);
      const plain = rows.map(stripAnsi);
      const footer = plain.findIndex((row) => row.includes('cache'));
      const header = plain.findIndex((row) =>
        row.startsWith(' Agents · 2 · Jobs · 6'),
      );
      assert.ok(footer > 0 && header === footer + 1, plain.join('\n'));
      assert.ok(rows.every((row) => stringWidth(row) === width));
      // Narrow, the name is cut from the middle so the id tail survives.
      assert.match(
        plain[header + 1]!,
        width >= 80
          ? /^ ● explore·abcdef12 +find the tests/
          : /^ ● explor…bcdef12/,
      );
      assert.match(
        plain[header + 2]!,
        width >= 80 ? /waiting for you/ : /waiting…/,
      );
      assert.match(rows[header + 2]!, /\x1b\[(?:[\d;]*;)?36m●/);
      assert.match(plain[header + 3]!, /^ ● j1 npm run dev/);
      assert.match(plain[header + 3]!, /1m 12s $/);
      assert.ok(rows[header + 3]!.includes(p.write_bg.slice(2, -1)));
      assert.ok(rows[header + 4]!.includes(p.agent_bg.slice(2, -1)));
      assert.match(plain[header + 4]!, /reading fil/);
      assert.match(plain.at(-1)!, /^ {2}… \+2 more jobs/);
      assert.ok(!plain.some((row) => row.includes('↓ select')));
    }
    assert.match(stripAnsi(stripHeader(0, 3, 30)), /^ Jobs · 3 +$/);
    // A subagent row has no background until it is selected or under the mouse; long
    // names keep their id tail.
    const selected = agentRows(state.subagents!, {
      width: 60,
      selected: 'session-0001-abcdef12',
    });
    assert.ok(selected[0]!.includes(p.sel_bg.slice(2, -1)));
    assert.ok(!/\x1b\[[\d;]*48;/.test(selected[1]!), selected[1]);
    const hovered = agentRows(state.subagents!, {
      width: 60,
      hover: 'session-0002-99999999',
    });
    assert.ok(!/\x1b\[[\d;]*48;/.test(hovered[0]!));
    assert.ok(hovered[1]!.includes(p.sel_bg.slice(2, -1)));
    const narrow = agentRows(state.subagents!, { width: 30 }).map(stripAnsi);
    assert.ok(
      narrow.every((row) => stringWidth(row) === 30),
      narrow.join('\n'),
    );
    assert.match(narrow[1]!, /9999/);
    assert.ok(!narrow[0]!.includes('tokens'));
    assert.equal(jobRows([job('j1', 'x')], { width: 40 }).length, 1);
  }
});

function welcomeInfo(over: Partial<WelcomeInfo> = {}): WelcomeInfo {
  return {
    version: '1.0.0',
    model: 'glm-5.3 • high',
    endpoint: 'open.bigmodel.cn',
    folder: '~/code/project',
    branch: 'main',
    items: [
      { kind: 'instructions', text: 'AGENTS.md', state: 'ok' },
      { kind: 'skills', text: '3 in .circle/skills', state: 'running' },
      {
        kind: 'extensions',
        text: '1 in .circle/extensions',
        state: 'error',
        errors: ['broken: Error: boom'],
      },
      { kind: 'settings', text: '.circle/settings.json', state: 'none' },
    ],
    recent: [
      {
        title: 'why does the export test fail on windows?',
        age: '2h',
        last: 'The path separator is the cause.',
      },
      { title: 'clean up', age: '3d', last: '' },
    ],
    more: 6,
    ...over,
  };
}

test('the welcome block draws the ring in its own colours, lamps that follow the session and the recent sessions', () => {
  const logos = PALETTES.map(([, p]) => {
    setPalette(p);
    return logoRows();
  });
  assert.deepEqual(logos[0], logos[1]);
  // logo.svg's ring in three rows of sextants (two by three sub-cells a cell).
  assert.deepEqual(logos[0]!.map(stripAnsi), ['🬞🬚🬆🬂🬊🬩🬏', '█     █', '🬁🬌🬱🬭🬵🬍🬀']);
  assert.ok(logos[0]!.every((row) => stringWidth(stripAnsi(row)) === 7));
  // Blue at the top, red at the bottom, purple on the right and orange on the left, as
  // logo.svg draws them; each cell in one colour.
  const colour = (row: number, cell: number): number[] => {
    const codes = [...logos[0]![row]!.matchAll(/38;2;(\d+);(\d+);(\d+)m/g)];
    return codes[cell]!.slice(1, 4).map(Number);
  };
  const [topR, , topB] = colour(0, 3);
  assert.ok(topB! > topR!, 'blue at the top');
  const [bottomR, , bottomB] = colour(2, 3);
  assert.ok(bottomR! > bottomB!, 'red at the bottom');
  const [leftR, , leftB] = colour(1, 0);
  assert.ok(leftR! > leftB!, 'orange on the left');
  const [, rightG, rightB] = colour(1, 1);
  assert.ok(rightB! > rightG!, 'purple on the right');
  for (const [, p] of PALETTES) {
    setPalette(p);
    const rows = welcomeRows(90, welcomeInfo());
    const plain = rows.map(stripAnsi);
    assert.ok(
      plain.some((row) =>
        row.includes('last: The path separator is the cause.'),
      ),
    );
    assert.equal(plain.filter((row) => row.includes('last:')).length, 1);
    // the version, the model and the folder beside the three rows of the ring
    assert.match(plain[0]!, /circle 1\.0\.0$/);
    assert.match(plain[1]!, /glm-5\.3 • high · open\.bigmodel\.cn$/);
    assert.match(plain[2]!, /~\/code\/project \(main\)$/);
    const at = (kind: string) =>
      rows.findIndex((row) => stripAnsi(row).includes(kind));
    assert.ok(rows[at('instructions')]!.includes(p.green + '●'));
    assert.ok(
      rows[at('skills')]!.includes(p.yellow + '●') ||
        rows[at('skills')]!.includes('2;33m●'),
    );
    assert.ok(rows[at('extensions')]!.includes(p.red + '●'));
    assert.match(plain[at('extensions') + 1]!, /^ {3} +broken: Error: boom$/);
    assert.ok(rows[at('extensions') + 1]!.includes(p.red));
    // Not lit: no lamp, the row is faint.
    assert.match(plain[at('settings')]!, /^ {3}settings/);
    assert.ok(rows[at('settings')]!.includes(p.faint + 'settings'));
    assert.match(plain.at(-2)!, /^ {3}… \+6 more · \/resume$/);
    assert.match(
      plain.find((row) => row.includes('clean up'))!,
      /clean up +3d$/,
    );
    assert.equal(plain.at(-1), '');
    const waiting = welcomeRows(
      90,
      welcomeInfo({ model: '', items: [], recent: [] }),
    ).map(stripAnsi);
    assert.ok(waiting.some((row) => row.endsWith('not connected yet')));
    assert.ok(!waiting.some((row) => row.includes('recent')));
    const narrow = welcomeRows(LOGO_MIN_WIDTH - 1, welcomeInfo()).map(
      stripAnsi,
    );
    assert.equal(narrow[0], ' circle 1.0.0');
    assert.ok(narrow.every((row) => stringWidth(row) <= LOGO_MIN_WIDTH - 1));
    coloursFrom(p, rows.slice(LOGO_ROWS_SKIP).join('\n'));
  }
});
const LOGO_ROWS_SKIP = 4;

test('in Terminal.app the ring is drawn in quadrants, which its fonts have, and in sextants elsewhere', (t) => {
  assert.equal(logoCellsFor({ TERM_PROGRAM: 'Apple_Terminal' }), 'quadrants');
  for (const program of ['otty', 'ghostty', 'iTerm.app', 'WezTerm', 'vscode'])
    assert.equal(logoCellsFor({ TERM_PROGRAM: program }), 'sextants');
  assert.equal(logoCellsFor({}), 'sextants');
  const rows = logoRows('quadrants');
  // logo.svg's ring in three rows of quadrants (two by two sub-cells a cell).
  assert.deepEqual(rows.map(stripAnsi), ['▗▞▀▀▀▚▖', '█     █', '▝▚▄▄▄▞▘']);
  for (const glyph of rows.map(stripAnsi).join('').replaceAll(' ', ''))
    assert.ok(
      glyph.codePointAt(0)! >= 0x2580 && glyph.codePointAt(0)! <= 0x259f,
      `${glyph} is a Block Element`,
    );
  // In the logo's own colours, as the sextants are: blue at the top, red at the bottom
  const colour = (row: number, cell: number): number[] =>
    [...rows[row]!.matchAll(/38;2;(\d+);(\d+);(\d+)m/g)]
      [cell]!.slice(1, 4)
      .map(Number);
  const [topR, , topB] = colour(0, 3);
  assert.ok(topB! > topR!, 'blue at the top');
  const [bottomR, , bottomB] = colour(2, 3);
  assert.ok(bottomR! > bottomB!, 'red at the bottom');
  assert.ok(
    stripAnsi(welcomeRows(90, welcomeInfo(), 'quadrants')[0]!).includes(
      '▗▞▀▀▀▚▖',
    ),
  );
  // The full-screen interface asks for the terminal it runs in
  const root = scratch(t);
  const app = new SessionApp(root, root, defaultSettings());
  const before = process.env.TERM_PROGRAM;
  cleanup(t, () => {
    if (before === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = before;
  });
  const top = (program: string): string => {
    process.env.TERM_PROGRAM = program;
    (app as any).syncStatus();
    return stripAnsi(app.state.welcome[0]!);
  };
  assert.ok(top('Apple_Terminal').includes('▗▞▀▀▀▚▖'));
  assert.ok(top('otty').includes('🬞🬚🬆🬂🬊🬩🬏'));
});

test('the welcome lists what the folder brings, unlit until trusted, blinking while it loads and green once loaded', (t) => {
  const root = scratch(t);
  const folder = join(root, 'project');
  mkdirSync(join(folder, '.circle', 'skills', 'deploy'), { recursive: true });
  mkdirSync(join(folder, '.circle', 'commands'), { recursive: true });
  writeFileSync(join(folder, 'AGENTS.md'), '# rules\n');
  writeFileSync(
    join(folder, '.circle', 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy\ndescription: Deploy it\n---\nbody\n',
  );
  writeFileSync(join(folder, '.circle', 'commands', 'ship.md'), 'Ship it\n');
  writeFileSync(join(folder, '.circle', 'settings.json'), '{}');
  const welcome = new WelcomeState(folder);
  const settings = defaultSettings();
  const info = (trusted: boolean, connected: boolean) =>
    welcome.info({
      version: '1',
      settings,
      connected,
      trusted,
    });
  const untrusted = info(false, false);
  assert.deepEqual(
    untrusted.items.map((item) => [item.kind, item.text, item.state]),
    [
      ['instructions', 'AGENTS.md', 'none'],
      // paths in the system's own separator
      ['skills', `1 in ${join('.circle', 'skills')}`, 'none'],
      ['commands', `1 in ${join('.circle', 'commands')}`, 'none'],
      ['settings', join('.circle', 'settings.json'), 'none'],
    ],
  );
  // Filled in as setup is answered: the model and its host once the connection is saved.
  assert.equal(untrusted.model, '');
  assert.equal(untrusted.endpoint, '');
  settings.initialized = true;
  settings.auth.base_url = 'https://open.bigmodel.cn/api/paas/v4';
  settings.auth.model = 'glm-5.3';
  const saved = info(false, false);
  assert.equal(saved.model, 'glm-5.3');
  assert.equal(saved.endpoint, 'open.bigmodel.cn');
  assert.deepEqual(
    info(true, false).items.map((item) => item.state),
    ['running', 'running', 'running', 'running'],
  );
  assert.deepEqual(
    info(true, true).items.map((item) => item.state),
    ['ok', 'ok', 'ok', 'ok'],
  );
  // An empty folder shows no rows.
  const empty = new WelcomeState(scratch(t)).info({
    version: '1',
    settings,
    connected: true,
    trusted: true,
  });
  assert.deepEqual(empty.items, []);
});

/** A folder of a test's own, with a home beside it, and the welcome's row of instruction files. */
function instructionFolder(t: Parameters<typeof scratch>[0]) {
  const root = realpathSync(scratch(t));
  const home = join(root, 'home');
  const folder = join(root, 'project');
  const write = (path: string, text: string): void => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  mkdirSync(home);
  mkdirSync(folder);
  const settings = trustFolder(defaultSettings(), folder);
  const welcome = new WelcomeState(folder);
  const row = (runtime?: AgentRuntime): string[] =>
    welcome
      .info({
        version: '1',
        settings: runtime?.options.settings ?? settings,
        ...(runtime ? { runtime } : {}),
        connected: runtime !== undefined,
        trusted: true,
      })
      .items.find((item) => item.kind === 'instructions')
      ?.text.split(', ') ?? [];
  const load = (options: Partial<RuntimeOptions> = {}): AgentRuntime => {
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace: folder,
        home,
        userHome: home,
        settings: structuredClone(settings),
        model: new ScriptedModel([
          { message: { id: 'a', role: 'assistant', content: 'ok' } },
        ]),
        headless: true,
        ...options,
      }),
    );
    cleanup(t, () => runtime.close());
    return runtime;
  };
  return { root, home, folder, settings, write, row, load };
}
test('the welcome leaves out the instruction files that the settings leave out, and lists those a session has read once it has loaded', async (t) => {
  const { home, folder, settings, write, row, load } = instructionFolder(t);
  const rule = (name: string): string => join('.claude', 'rules', name);
  write(join(folder, 'AGENTS.md'), 'shared');
  write(join(folder, 'CLAUDE.md'), 'for another program');
  write(join(folder, 'MEMORY.md'), '# Memory\n\n- a note\n');
  write(join(folder, rule('api.md')), '---\npaths: "src/api/**"\n---\napi');
  write(join(folder, rule('style.md')), 'style');
  assert.deepEqual(row(), [
    'AGENTS.md',
    'CLAUDE.md',
    rule('api.md'),
    rule('style.md'),
    'MEMORY.md',
  ]);
  settings.instructionExcludes = ['**/CLAUDE.md', '**/rules/a*.md'];
  assert.deepEqual(row(), ['AGENTS.md', rule('style.md'), 'MEMORY.md']);
  settings.instructionExcludes = ['**/CLAUDE.md'];
  const runtime = load();
  // A rule with `paths` waits for a file it names: the session has not read it
  assert.deepEqual(row(runtime), ['AGENTS.md', rule('style.md'), 'MEMORY.md']);
  // Nor has a conversation read a file that came after its first message, until it reads its files again
  await runtime.harness.run('hello');
  write(join(folder, 'CLAUDE.local.md'), 'on this machine');
  runtime.refreshPrompt();
  assert.deepEqual(row(runtime), ['AGENTS.md', rule('style.md'), 'MEMORY.md']);
  runtime.reloadInstructions();
  assert.deepEqual(row(runtime), [
    'AGENTS.md',
    rule('style.md'),
    'CLAUDE.local.md',
    'MEMORY.md',
  ]);
  // --no-context-files leaves the memory
  const without = load({
    run: { ...defaultRunOptions(), no_context_files: true },
  });
  assert.deepEqual(row(without), ['MEMORY.md']);
  // As the terminal draws it
  const app = new SessionApp(folder, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => ui.input.close());
  for (const [open, names] of [
    [runtime, `AGENTS.md, ${rule('style.md')}`],
    [without, 'MEMORY.md'],
  ] as const) {
    app.runtime = open;
    ui.repaint();
    const drawn = app.state.welcome
      .map(stripAnsi)
      .filter((line) => line.includes(' instructions '));
    assert.equal(drawn.length, 1);
    assert.ok(drawn[0]!.includes(` ${names}`), drawn[0]);
    assert.ok(!drawn[0]!.includes('CLAUDE.md'), drawn[0]);
  }
});
test('the welcome lists a linked instruction file, or folder of rules, once the session has read what it leads to', (t) => {
  const { root, folder, settings, write, row, load } = instructionFolder(t);
  write(join(root, 'AGENTS.md'), 'of the folder above');
  write(join(root, 'standards', 'review.md'), 'review');
  mkdirSync(join(folder, '.claude', 'rules'), { recursive: true });
  const shared = join('.claude', 'rules', 'shared');
  try {
    symlinkSync(join(root, 'AGENTS.md'), join(folder, 'AGENTS.md'));
    symlinkSync(join(root, 'standards'), join(folder, shared));
  } catch {
    return t.skip('this account cannot make links');
  }
  const file = displayPath(join(folder, 'AGENTS.md'));
  const rules = displayPath(join(folder, shared) + sep);
  assert.deepEqual(row(), [file, rules]);
  // The file was read under its name in the folder above, and the rules wait for the person's yes
  assert.deepEqual(row(load()), [file]);
  recordExternalImports(settings, folder, true);
  assert.deepEqual(row(load({ settings })), [file, rules]);
});

test('the welcome lists a short title and an untitled session, including the newest', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const speak = async (title: string, text: string): Promise<string> => {
    await delay(5);
    const session = store.create(root, 'm', title);
    store.append(session.id, [
      { id: session.id + 'u', role: 'user', content: text },
      { id: session.id + 'a', role: 'assistant', content: 'ok' },
    ]);
    return session.id;
  };
  await speak('older task', 'an older request about the build');
  await speak('', 'a message with no title');
  const hi = await speak('hi', 'hi');
  const blank = store.create(root, 'm', '');
  const welcome = new WelcomeState(root);
  const settings = defaultSettings();
  const info = (id: string) =>
    welcome.info({
      version: '1',
      settings,
      runtime: {
        session: { id },
        store,
        extensions: { extensions: [] },
        harness: { model: { model: 'm' } },
        thinkingLevel: '',
      } as unknown as AgentRuntime,
      connected: true,
      trusted: true,
    });
  const first = info('other');
  assert.deepEqual(
    first.recent.map(({ title }) => title),
    ['hi', '(untitled)', 'older task'],
  );
  assert.equal(first.more, 0);
  assert.equal(
    store.list(root).some((session) => session.id === blank.id),
    false,
  );
  assert.equal(info(blank.id).recent[0]?.title, 'hi');
  const open = info(hi);
  assert.equal(
    open.recent.some(({ title }) => title === 'hi'),
    false,
  );
  assert.equal(open.recent[0]?.title, '(untitled)');
  await speak('just now', 'a newer request');
  const next = info(blank.id);
  assert.equal(next.recent[0]?.title, 'just now');
  assert.ok(next.recent.some(({ title }) => title === 'hi'));
  assert.equal(next.more, 1);
});

test('a recent session previews the last visible message of its selected branch', (t) => {
  assert.equal(
    lastVisibleReply([
      { id: 'u', role: 'user', content: 'raw', display: '**Shown** request' },
      { id: 'hidden', role: 'assistant', content: 'hidden', internal: 'note' },
      {
        id: 'call',
        role: 'assistant',
        content: 'not a reply',
        tool_calls: [{ id: 'c', name: 'read_file', args: {} }],
      },
      { id: 'tool', role: 'tool', content: 'tool result' },
      { id: 'empty', role: 'assistant', content: '  ' },
      {
        id: 'a',
        role: 'assistant',
        content:
          '## Result\nUse `path` and [the guide](https://example.com).\nNext line.',
      },
    ]),
    'Result Use path and the guide. Next line.',
  );
  assert.equal(
    lastVisibleReply([
      { id: 'u', role: 'user', content: 'raw', display: '**Shown** request' },
    ]),
    'Shown request',
  );
  assert.equal(
    lastVisibleReply([{ id: 'hidden', role: 'system', content: 'hidden' }]),
    '',
  );
  const store = new CheckpointStore();
  t.after(() => store.close());
  const session = store.create('/project', 'test');
  const root = store.append(session.id, [
    { id: 'u', role: 'user', content: 'start' },
  ]);
  const selected = store.append(session.id, [
    { id: 'a', role: 'assistant', content: 'selected branch' },
  ]);
  store.select(session.id, root);
  store.append(session.id, [
    { id: 'b', role: 'assistant', content: 'other branch' },
  ]);
  store.select(session.id, selected);
  assert.equal(lastVisibleReply(store.messages(session.id)), 'selected branch');
});

test('shared recent titles show the first reply, or the short id when the reply matches', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const speak = async (title: string, reply: string): Promise<string> => {
    await delay(5);
    const session = store.create(root, 'm', title);
    store.append(session.id, [
      { id: session.id + 'u', role: 'user', content: 'hi' },
      { id: session.id + 'a', role: 'assistant', content: reply },
    ]);
    return session.id;
  };
  const hello = await speak('hi', 'hello there');
  const ready = await speak('hi', 'ready now');
  const welcome = new WelcomeState(root);
  const settings = defaultSettings();
  const info = (id: string) =>
    welcome.info({
      version: '1',
      settings,
      runtime: {
        session: { id },
        store,
        extensions: { extensions: [] },
        harness: { model: { model: 'm' } },
        thinkingLevel: '',
      } as unknown as AgentRuntime,
      connected: true,
      trusted: true,
    });
  assert.deepEqual(
    info('other').recent.map(({ title }) => title),
    ['hi · ready now', 'hi · hello there'],
  );
  const again = await speak('hi', 'ok');
  const twin = await speak('hi', 'ok');
  const rows = info('other').recent.map(({ title }) => title);
  assert.equal(rows[0], `hi · ${twin.slice('circle-'.length)}`);
  assert.equal(rows[1], `hi · ${again.slice('circle-'.length)}`);
  assert.equal(rows[2], 'hi · ready now');
  assert.deepEqual(info(hello).recent[0], info('other').recent[0]);
});

test('thinking rows have no background on a dark theme and on a light one', () => {
  const text = '**Check the notes**\n\nThe file has three lines.';
  for (const [, p] of PALETTES) {
    setPalette(p);
    const folded = thinkingRows(text, {
      done: true,
      seconds: 1.2,
      expanded: false,
      width: 80,
    });
    assert.equal(folded.length, 1);
    assert.match(
      stripAnsi(folded[0]!),
      /^ ∴ Thought 1\.2s · Check the notes {2}ctrl\+t +$/,
    );
    const resumed = thinkingRows('The file has three lines.', {
      done: true,
      expanded: false,
      width: 80,
    });
    assert.match(stripAnsi(resumed[0]!), /^ ∴ Thought ctrl\+t +$/);
    assert.equal(stripAnsi(resumed[0]!).includes('Thought  ctrl'), false);
    assert.equal(stringWidth(folded[0]!), 80);
    assert.ok(folded[0]!.includes(p.reason.slice(2, -1)));
    assert.ok(folded[0]!.includes(p.faint.slice(2, -1)));
    assert.ok(!folded[0]!.includes(p.think_bg.slice(2, -1)));
    assert.ok(!folded[0]!.includes('\x1b[48'));
    const open = thinkingRows(text, {
      done: true,
      seconds: 1.2,
      expanded: true,
      width: 80,
    });
    assert.ok(open.length > 1);
    assert.ok(open[0]!.includes(p.reason_dim.slice(2, -1)));
    assert.ok(open.slice(1).some((row) => row.includes(p.faint.slice(2, -1))));
    assert.ok(
      open.some((row) => stripAnsi(row).includes('The file has three lines.')),
    );
    for (const row of open) {
      assert.equal(stringWidth(row), 80);
      assert.ok(!row.includes(p.think_bg.slice(2, -1)));
      assert.ok(!row.includes('\x1b[48'));
    }
    const live = thinkingRows('**Still reading**\n\nThe rest.', {
      done: false,
      expanded: false,
      width: 40,
    });
    assert.match(
      stripAnsi(live[0]!),
      /^ ∴ Thinking · Still reading {2}ctrl\+t +$/,
    );
    assert.ok(live[0]!.includes(p.reason.slice(2, -1)));
    assert.ok(!live[0]!.includes('\x1b[48'));
  }
});

test('a rejection with no thought does not draw Thought 0.0s', () => {
  for (const text of ['', ' ', '\n', '\u200b'])
    assert.deepEqual(
      thinkingRows(text, {
        done: true,
        seconds: 0,
        expanded: false,
        width: 80,
      }),
      [],
    );
  const row = stripAnsi(
    thinkingRows('**Check the notes**\n\nThe file has three lines.', {
      done: true,
      seconds: 1.2,
      expanded: false,
      width: 80,
    })[0]!,
  );
  assert.match(row, /∴ Thought 1\.2s · Check the notes/);
});

test('a finished call that omitted cache fields reads cache N/A', async (t) => {
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  const model = new ScriptedModel([
    {
      message: {
        id: 'omitted',
        role: 'assistant',
        content: 'done',
        cache_reported: false,
      },
      usage: { input_tokens: 1500, output_tokens: 42, cache_read_tokens: 0 },
    },
    {
      message: {
        id: 'reported',
        role: 'assistant',
        content: 'again',
      },
      usage: { input_tokens: 100, output_tokens: 8, cache_read_tokens: 0 },
    },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('look at the workspace and say what is there');
  const omitted = runtime.stats().usage;
  assert.equal(omitted.cache_unreported_input, 1500);
  assert.equal(omitted.input_tokens, 1500);
  const row = stripAnsi(footerRow({ usage: omitted }, '', 80));
  assert.match(row, /cache N\/A/);
  assert.equal(row.includes('cache 0.0%'), false);
  await runtime.harness.run('look at the workspace and say what is there');
  const mixed = runtime.stats().usage;
  assert.equal(mixed.input_tokens, 1600);
  assert.equal(mixed.cache_unreported_input, 1500);
  const mixedRow = stripAnsi(footerRow({ usage: mixed }, '', 80));
  assert.match(mixedRow, /cache 0\.0%/);
  assert.equal(mixedRow.includes('cache N/A'), false);
});

test('a real turn renders short tool rows, a folded read, a folded thought with its time and a usage line without the approval wait', async (t) => {
  const root = scratch(t);
  writeFileSync(join(root, 'notes.txt'), 'one\ntwo\nthree\n');
  let settings = defaultSettings();
  settings = trustFolder(settings, root);
  const answer: Message = {
    id: 'answer',
    role: 'assistant',
    content: 'Read it.',
    thinking: '**Check the notes**\n\nThe file has three lines.',
  };
  const model = new ScriptedModel([
    {
      message: {
        id: 'call-read',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', name: 'read_file', args: { file_path: 'notes.txt' } },
        ],
      },
      usage: { input_tokens: 1000, output_tokens: 40, cache_read_tokens: 0 },
    },
    {
      message: {
        id: 'call-write',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c2',
            name: 'write_file',
            args: { file_path: 'out.txt', content: 'x' },
          },
        ],
      },
      usage: { input_tokens: 1100, output_tokens: 30, cache_read_tokens: 0 },
    },
    async (request) => {
      request.token('**Check the notes**\n\nThe file', true);
      await delay(60);
      request.token('Read it.');
      return {
        message: answer,
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 0 },
      };
    },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      approve: async () => {
        await delay(400);
        return 'approve';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  const turns = new TurnStatus(() => 0.35);
  runtime.bus.subscribe((event) =>
    turns.apply(event, () => runtime.harness.messages.at(-1)?.id),
  );
  const started = Date.now();
  await runtime.harness.run('read the notes');
  const total = (Date.now() - started) / 1000;
  assert.equal(turns.verb, BUSY_VERBS[3]);
  assert.equal(turns.tokens, 370);
  const usage = turns.usage.answer!;
  assert.deepEqual([usage.input, usage.output], [3300, 370]);
  assert.ok(usage.seconds < total - 0.3, `${usage.seconds} of ${total}`);
  assert.ok(turns.thinking.answer! >= 0.05);
  for (const [, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.messages = runtime.harness.messages;
    turns.fill(state);
    let rows = renderScreen(state, 80, 40);
    let plain = rows.map(stripAnsi);
    const read = plain.findIndex((row) => row.startsWith(' ● Read(notes.txt)'));
    assert.ok(read >= 0, plain.join('\n'));
    assert.ok(rows[read]!.includes(p.read_bg.slice(2, -1)));
    assert.equal(plain[read + 1]!.trimEnd(), '   ⎿ Read 3 lines · ctrl+o');
    assert.ok(rows[read + 1]!.includes(p.read_bg.slice(2, -1)));
    // Consecutive calls are one group with no blank row; the answer is its own block.
    assert.match(plain[read + 2]!, /^ ● Write\(out\.txt\)/);
    assert.ok(rows[read + 2]!.includes(p.write_bg.slice(2, -1)));
    const thought = plain.findIndex((row) => row.startsWith(' ∴ Thought'));
    assert.match(
      plain[thought]!,
      /^ ∴ Thought 0\.\ds · Check the notes {2}ctrl\+t/,
    );
    assert.ok(rows[thought]!.includes(p.reason.slice(2, -1)));
    assert.ok(!rows[thought]!.includes(p.think_bg.slice(2, -1)));
    assert.ok(!rows[thought]!.includes('\x1b[48'));
    assert.match(plain[thought + 1]!, /^ ● Read it\./);
    assert.match(plain[thought + 2]!.trimEnd(), /^ {3}\d+s · ↑ 3\.3k · ↓ 370$/);
    assert.ok(rows[thought + 2]!.includes(p.dim));
    coloursFrom(p, rows.join('\n'));
    // ctrl+t shows the thought's text on the terminal background; hiding thinking drops the row.
    state.thinkingExpanded = true;
    const open = renderScreen(state, 80, 40);
    plain = open.map(stripAnsi);
    const body = open.find((row) =>
      stripAnsi(row).includes('The file has three lines.'),
    );
    assert.ok(body);
    assert.ok(body!.includes(p.faint.slice(2, -1)));
    assert.ok(!body!.includes(p.think_bg.slice(2, -1)));
    assert.ok(!plain.some((row) => row.includes('ctrl+t')));
    state.showThinking = false;
    rows = renderScreen(state, 80, 40);
    assert.ok(!rows.some((row) => stripAnsi(row).includes('∴')));
    // ctrl+o shows the read in full.
    state.showTools = true;
    plain = renderScreen(state, 80, 40).map(stripAnsi);
    assert.ok(plain.some((row) => row.includes('⎿ 1    one')));
  }
});

test('long and failed results fold to six lines, a fixable mistake is struck through and an unanswered call waits for you', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.waiting = true;
    state.messages = [
      {
        id: 'a',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', name: 'execute', args: { command: 'npm test\nmore' } },
          {
            id: 'c2',
            name: 'edit_file',
            args: { file_path: '/very/long/path/to/file.ts' },
          },
          { id: 'c3', name: 'grep', args: { pattern: 'TODO' } },
          { id: 'c4', name: 'write_todos', args: {} },
        ],
      },
      {
        id: 'r1',
        role: 'tool',
        tool_call_id: 'c1',
        name: 'execute',
        status: 'success',
        content: Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'),
      },
      {
        id: 'r2',
        role: 'tool',
        tool_call_id: 'c2',
        name: 'edit_file',
        status: 'error',
        recoverable: true,
        content: 'old_string not found',
      },
    ];
    const rows = renderScreen(state, 70, 40);
    const plain = rows.map(stripAnsi);
    const bash = plain.findIndex((row) => row.startsWith(' ● Bash(npm test)'));
    assert.ok(bash >= 0, plain.join('\n'));
    assert.equal(plain[bash + 6]!.trim(), 'line 5');
    assert.equal(plain[bash + 7]!.trim(), '… +4 lines · ctrl+o');
    const edit = plain.findIndex((row) => row.includes('Edit(…/to/file.ts)'));
    assert.match(plain[edit]!, /^ {3}Edit/);
    assert.ok(rows[edit]!.includes(';2;9m'));
    const grep = plain.findIndex((row) => row.includes('Grep(TODO)'));
    assert.match(plain[grep]!, /^ ● Grep\(TODO\) {2}waiting for you/);
    assert.ok(rows[grep]!.includes(';36m●'));
    assert.ok(!plain.some((row) => row.includes('TodoWrite')));
  }
});

test('the auto theme follows a dark/light flip with a flash, ignores the first answer and falls back to COLORFGBG', async () => {
  const flips: (string | undefined)[] = [];
  const watch = new ThemeWatch(
    'auto',
    () => {},
    (flip) => flips.push(flip),
    {},
  );
  watch.apply();
  assert.equal(palette().is_dark, true);
  const report = (fg: string, bg: string) => {
    watch.feed({ type: 'color', slot: 10, color: fg });
    watch.feed({ type: 'color', slot: 11, color: bg });
  };
  report('#ffffff', '#000000');
  await delay(200);
  report('#ffffff', '#000000');
  await delay(200);
  report('#000000', '#ffffff');
  await delay(200);
  report('#000000', '#fefefe');
  await delay(200);
  watch.close();
  assert.deepEqual(flips, [undefined, 'light', undefined]);
  assert.equal(palette().is_dark, false);
  new ThemeWatch(
    'auto',
    () => {},
    () => {},
    { COLORFGBG: '0;15' },
  ).apply();
  assert.equal(palette().bg_hex, DEFAULT_LIGHT[1]);
  new ThemeWatch(
    'auto',
    () => {},
    () => {},
    { COLORFGBG: '15;0' },
  ).apply();
  assert.equal(palette().bg_hex, DEFAULT_DARK[1]);
  new ThemeWatch(
    'dark',
    () => {},
    () => {},
    { COLORFGBG: '0;15' },
  ).apply();
  assert.equal(palette().bg_hex, DEFAULT_DARK[1]);
});

test('the session window title, /themes and ctrl+t say what changed', async (t) => {
  assert.equal(windowTitle('', '/home/me/project'), 'circle - project');
  assert.equal(
    windowTitle('fix the export test\nmore', '/home/me/project'),
    'circle - fix the export test - project',
  );
  assert.equal(
    windowTitle('a'.repeat(80), '/p').length,
    'circle - '.length + 40 + ' - p'.length,
  );
  const root = scratch(t);
  const settings = defaultSettings();
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model: new ScriptedModel(),
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const app = new SessionApp(root, root, settings);
  app.runtime = runtime;
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => {
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  await app.command('themes', 'light');
  assert.equal(app.state.notices.at(-1), 'Theme → light');
  assert.equal(palette().is_dark, false);
  await app.command('themes', 'auto');
  assert.equal(
    app.state.notices.at(-1),
    `Theme → auto (${palette().is_dark ? 'dark' : 'light'})`,
  );
  ui.handle({ type: 'key', key: 'ctrl+t', char: '' });
  assert.equal(app.state.thinkingExpanded, true);
  assert.equal(app.state.flash, 'Thinking expanded');
  ui.handle({ type: 'key', key: 'ctrl+t', char: '' });
  assert.equal(app.state.flash, 'Thinking collapsed');
  // The header and welcome come from the session's own state.
  ui.repaint();
  assert.equal(app.state.connected, true);
  assert.equal(app.state.gate, false);
  assert.ok(
    app.state.welcome.some((row: string) =>
      stripAnsi(row).includes('scripted'),
    ),
  );
});

test('every status row fits a narrow screen: rows are cut at the edge and keep their colours', () => {
  for (const [, p] of PALETTES) {
    setPalette(p);
    const state = screen();
    state.busy = true;
    state.planMode = true;
    state.flash = 'Theme → light';
    state.contextInput = 95_000;
    state.contextWindow = 100_000;
    state.welcome = welcomeRows(20, welcomeInfo());
    state.turnUsage = { r: { seconds: 12, input: 24_100, output: 451 } };
    state.messages = [
      { id: 'u', role: 'user', content: 'fix the very long thing 中文' },
      {
        id: 'a',
        role: 'assistant',
        content: '',
        thinking: '**Plan**\n\nlook first',
        tool_calls: [
          {
            id: 'c',
            name: 'execute',
            args: { command: 'npm test -- --grep long' },
          },
        ],
      },
      {
        id: 'r',
        role: 'tool',
        tool_call_id: 'c',
        name: 'execute',
        status: 'error',
        content: 'x'.repeat(300),
      },
    ];
    state.subagents = [
      {
        id: 'session-abcdef12',
        name: 'general-purpose',
        description: 'general-purpose: find the tests',
        messages: [],
        state: 'running',
        started: Date.now() - 30_000,
        tokens: 3400,
      },
    ];
    state.jobs = [job('j1', 'npm run dev -- --port 3000')];
    for (const width of [12, 15, 20, 24, 33])
      for (const height of [8, 24]) {
        const rows = renderScreen(state, width, height);
        assert.equal(rows.length, height);
        for (const row of rows)
          assert.equal(stringWidth(row), width, JSON.stringify(stripAnsi(row)));
      }
  }
});

test('an attached session shows the busy verb while it works and the turn line after it ends', async (t) => {
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  let label = '';
  let streamingFooter = '';
  const model = new ScriptedModel([
    async (request) => {
      ui.repaint();
      label =
        rendered.map(stripAnsi).find((row) => row.startsWith('╭──')) ?? '';
      streamingFooter =
        rendered.map(stripAnsi).find((row) => row.includes('cache ')) ?? '';
      request.token('done');
      return {
        message: { id: 'final', role: 'assistant', content: 'done' },
        usage: { input_tokens: 1500, output_tokens: 42, cache_read_tokens: 0 },
      };
    },
  ]);
  await app.attach({
    workspace: root,
    home: root,
    settings,
    model,
    headless: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    await app.runtime?.close();
  });
  // Loaded: nothing was sent yet, so the footer has the key hint and no meters.
  assert.equal(app.state.connected, true);
  assert.ok(!rendered.some((row) => stripAnsi(row).includes('cache')));
  assert.ok(
    rendered.some((row) => stripAnsi(row).trim() === '? for shortcuts'),
  );
  await app.submit('hello');
  const verbs = BUSY_VERBS.join('|');
  assert.match(label, new RegExp(`^╭──(${verbs})… · \\d+s · ↓ 0─`));
  assert.match(streamingFooter, /↑ N\/A/);
  assert.match(streamingFooter, /cache N\/A/);
  assert.equal(streamingFooter.includes('↑ 0'), false);
  assert.equal(streamingFooter.includes('cache 0.0%'), false);
  ui.repaint();
  const plain = rendered.map(stripAnsi);
  const answer = plain.findIndex((row) => row.startsWith(' ● done'));
  assert.ok(answer > 0, plain.join('\n'));
  assert.match(plain[answer + 1]!.trimEnd(), /^ {3}\d+s · ↑ 1\.5k · ↓ 42$/);
  assert.deepEqual(app.state.turnUsage?.final, {
    seconds: app.state.turnUsage!.final!.seconds,
    input: 1500,
    output: 42,
    // The scripted model has no price in dollars
    cost: null,
  });
});

test('the retry on the busy line goes when a new step starts or a steering message is read', () => {
  const turns = new TurnStatus(() => 0.35);
  const event = (kind: string, payload: Record<string, unknown> = {}) =>
    ({
      kind,
      payload,
      tags: {},
      run_id: '',
      parent_run_id: null,
      seq: 0,
      ts: '',
    }) as unknown as Parameters<TurnStatus['apply']>[0];
  const retry = event('info', {
    model_notice: { event: 'retry', kind: 'timeout', attempt: 3, max: 10 },
  });
  for (const next of ['llm_start', 'steer']) {
    turns.apply(retry, () => undefined);
    assert.equal(turns.retry, 'timeout 3/10');
    turns.apply(event(next), () => undefined);
    assert.equal(turns.retry, undefined, next);
  }
});

test("a finished turn keeps its requests' tokens and, when every one is priced in dollars, its cost", () => {
  const turns = new TurnStatus(() => 0.35);
  const event = (
    kind: string,
    payload: Record<string, unknown> = {},
    usage?: Record<string, number>,
  ) =>
    ({
      kind,
      payload,
      tags: {},
      run_id: '',
      parent_run_id: null,
      seq: 0,
      ts: '',
      ...(usage ? { usage } : {}),
    }) as unknown as Parameters<TurnStatus['apply']>[0];
  const last = () => 'final';
  const priced = (amount: number) => ({
    message: { id: 'm', cost: { currency: 'USD', amount } },
  });
  turns.apply(event('run_start'), last);
  turns.apply(event('llm_token', { text: 'streaming text' }), last);
  // The count is the endpoint's, given when a request ends
  assert.equal(turns.tokens, 0);
  turns.apply(
    event('llm_end', priced(0.01), { input_tokens: 900, output_tokens: 42 }),
    last,
  );
  assert.equal(turns.tokens, 42);
  turns.apply(
    event('llm_end', priced(0.02), { input_tokens: 950, output_tokens: 8 }),
    last,
  );
  turns.apply(event('run_end'), last);
  const usage = turns.usage.final!;
  assert.deepEqual(
    { input: usage.input, output: usage.output },
    { input: 1850, output: 50 },
  );
  assert.equal(usage.cost!.toFixed(2), '0.03');
  // A request without a price in dollars leaves the turn's cost unknown
  const unpriced = new TurnStatus(() => 0.35);
  unpriced.apply(event('run_start'), last);
  unpriced.apply(event('llm_end', priced(0.01), { output_tokens: 1 }), last);
  unpriced.apply(event('llm_end', { message: { id: 'm2' } }), last);
  unpriced.apply(event('run_end'), last);
  assert.equal(unpriced.usage.final!.cost, null);
  // A negative receipt is not a credit. The turn keeps the priced calls.
  const credited = new TurnStatus(() => 0.35);
  credited.apply(event('run_start'), last);
  credited.apply(event('llm_end', priced(0.02), { output_tokens: 1 }), last);
  credited.apply(event('llm_end', priced(-0.0182), { output_tokens: 1 }), last);
  credited.apply(event('run_end'), last);
  assert.equal(credited.usage.final!.cost, 0.02);
  const onlyCredit = new TurnStatus(() => 0.35);
  onlyCredit.apply(event('run_start'), last);
  onlyCredit.apply(
    event('llm_end', priced(-0.0182), { output_tokens: 162 }),
    last,
  );
  onlyCredit.apply(event('run_end'), last);
  assert.equal(onlyCredit.usage.final!.cost, 0);
});
