import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionApp } from '../src/tui/session_app.js';
import {
  renderScreen,
  transcriptRows,
  type ScreenState,
} from '../src/tui/render.js';
import { jobRows } from '../src/tui/strip_rows.js';
import { detailRows, taskSummaryRows } from '../src/tui/agent_rows.js';
import { formatTokens } from '../src/tui/status_rows.js';
import type { SubagentView } from '../src/tui/subagents.js';
import { AgentRuntime } from '../src/runtime.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { saveSecret } from '../src/secrets.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../src/ink/theme.js';
import { planRows } from '../src/ink/components/plan_panel.js';
import { loopFrame } from '../src/ink/components/loop_frame.js';
import { stripAnsi } from '../src/ink/string_width.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import type { Job } from '../src/jobs.js';
import type { EventKind } from '../src/events.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

const reply = (
  content: string,
  calls: Message['tool_calls'] = [],
): ModelResponse => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
  },
  usage: emptyUsage(),
});
function state(over: Partial<ScreenState> = {}): ScreenState {
  return {
    messages: [],
    notices: [],
    welcome: [],
    draft: '',
    draftCursor: 0,
    streaming: '',
    thinking: '',
    usage: emptyUsage(),
    flash: '',
    started: Date.now(),
    scroll: 0,
    hiddenTurns: 0,
    todos: [],
    workspace: '/tmp/work',
    version: '1.0.3',
    model: 'scripted',
    ...over,
  } as ScreenState;
}
function agent(index: number, over: Partial<SubagentView> = {}): SubagentView {
  return {
    id: `session-${index}-00000000${index}`,
    name: 'general-purpose',
    description: `general-purpose: task ${index}`,
    messages: [],
    state: 'running',
    started: Date.now() - 10_000,
    tokens: 1000 * index,
    ...over,
  };
}
function bigScreen(t: Parameters<typeof scratch>[0]): void {
  for (const [name, value] of [
    ['rows', 50],
    ['columns', 120],
  ] as const) {
    const before = Object.getOwnPropertyDescriptor(process.stdout, name);
    Object.defineProperty(process.stdout, name, {
      value,
      configurable: true,
      writable: true,
    });
    cleanup(t, () => {
      if (before) Object.defineProperty(process.stdout, name, before);
      else delete (process.stdout as { rows?: number; columns?: number })[name];
    });
  }
}

// A session whose main turn starts `count` task subagents together. Each subagent holds
// until released; one whose task says `write` first asks to write a file.
async function subagents(
  t: Parameters<typeof scratch>[0],
  tasks: string[],
  background = false,
) {
  bigScreen(t);
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  let open = false;
  const held: (() => void)[] = [];
  const release = (): void => {
    open = true;
    for (const go of held.splice(0)) go();
  };
  const route = async (request: ModelRequest): Promise<ModelResponse> => {
    const first = String(
      request.messages.find((m) => m.role === 'user')?.content,
    );
    const last = request.messages.at(-1)!;
    if (first === 'start them')
      return last.role === 'tool'
        ? reply('All done.')
        : reply(
            '',
            tasks.map((description, index) => ({
              id: `task-${index}`,
              name: 'task',
              args: {
                description,
                subagent_type: 'general-purpose',
                ...(background ? { background: true } : {}),
              },
            })),
          );
    if (first.includes('write') && last.role === 'user')
      return reply('', [
        {
          id: `write-${first}`,
          name: 'write_file',
          args: { file_path: 'notes/a.md', content: 'hello' },
        },
      ]);
    if (!open) await new Promise<void>((go) => held.push(go));
    return reply(`finished ${first}`);
  };
  const model = new ScriptedModel(
    Array.from(
      { length: 100 },
      () => (request: ModelRequest) => route(request),
    ),
  );
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  let rendered: string[] = [];
  let paints = 0;
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
    paints++;
  };
  await app.attach({
    workspace: root,
    home: root,
    settings,
    model,
    headless: true,
  });
  const runtime = app.runtime!;
  cleanup(t, async () => {
    release();
    ui.off?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    if (ui.renderTimer) clearTimeout(ui.renderTimer);
    ui.input.close();
    await runtime.close();
  });
  const turn = runtime.harness.run('start them');
  // closing the runtime at the end stops a turn a test left running
  void turn.catch(() => {});
  const frame = (): string[] => {
    ui.repaint();
    return rendered;
  };
  const running = (): number =>
    (app.state.subagents ?? []).filter((view) =>
      ['running', 'waiting'].includes(view.state),
    ).length;
  const mouse = (action: string, button: number, x: number, y: number): void =>
    ui.handle({ type: 'mouse', action, button, x, y });
  const key = (name: string, char = ''): void =>
    ui.handle({ type: 'key', key: name, char });
  return {
    app,
    ui,
    runtime,
    model,
    turn,
    frame,
    running,
    mouse,
    key,
    release,
    paints: () => paints,
    /** The frame last drawn, without drawing another. */
    rows: () => rendered,
  };
}

test('a subagent record shows a JSON result in the space for its tool summary', () => {
  const call = { id: 'probe', name: 'mcp__fixture__check', args: {} };
  const cases = [
    [
      JSON.stringify({ note: 'fixture', status: 'accepted' }, null, 2),
      'status: accepted',
    ],
    [JSON.stringify({ status: 'rejected' }, null, 2), 'status: rejected'],
    [JSON.stringify({ result: { count: 2 } }, null, 2), 'result: {"count":2}'],
    [JSON.stringify([{ count: 2 }], null, 2), '[{"count":2}]'],
    ['\n  ordinary first line\nsecond line', 'ordinary first line'],
    ['', 'returned'],
  ] as const;
  for (const [content, summary] of cases) {
    const result: Message = {
      id: 'result',
      role: 'tool',
      tool_call_id: call.id,
      content,
    };
    const view = agent(1, {
      state: 'done',
      messages: [
        { id: 'call', role: 'assistant', content: '', tool_calls: [call] },
        result,
      ],
    });
    const rows = detailRows(view, { width: 80, expanded: true }).map(stripAnsi);
    assert.equal(
      rows.find((row) => row.includes(call.name))?.trim(),
      `● ${call.name}() ${summary}`,
    );
    if (summary === 'status: rejected') {
      const narrow = detailRows(view, { width: 37, expanded: true })
        .map(stripAnsi)
        .find((row) => row.includes(call.name))!;
      assert.equal(narrow.length, 37);
      assert.ok(narrow.trimEnd().endsWith('…'));
    }
    assert.equal(result.content, content);
  }
});

test('the strip lists only subagents that run: a selected one that ended leaves no row behind', () => {
  const done = agent(1, { state: 'done', updated: Date.now() });
  const live = agent(2);
  let rows = renderScreen(
    state({ subagents: [done, live], selectedAgent: done.id }),
    100,
    40,
  ).map(stripAnsi);
  assert.ok(rows.some((row) => row.startsWith(' Agents · 1')));
  assert.ok(!rows.some((row) => row.includes('general-purpose·00000001')));
  assert.ok(rows.some((row) => row.includes('general-purpose·00000002')));
  // nothing runs: no header, no stray row under the footer
  const s = state({
    subagents: [done],
    selectedAgent: done.id,
    usage: { ...emptyUsage(), input_tokens: 10, output_tokens: 1 },
  });
  rows = renderScreen(s, 100, 40).map(stripAnsi);
  assert.equal(s.stripAgents, undefined);
  assert.ok(!rows.some((row) => row.includes('general-purpose·')));
  assert.equal(rows.at(-1)!.trim().startsWith('↑'), true, rows.at(-1));
});

test('the strip window stays where the wheel left it and follows the selection otherwise', () => {
  const agents = Array.from({ length: 10 }, (_, index) => agent(index));
  const s = state({ subagents: agents });
  renderScreen(s, 100, 40);
  assert.equal(s.stripAgents!.scrollable, true);
  assert.deepEqual(
    s.stripAgents!.ids,
    agents.slice(0, 6).map((view) => view.id),
  );
  renderScreen({ ...s, stripStart: 3 }, 100, 40);
  const moved = { ...s, stripStart: 3 };
  renderScreen(moved, 100, 40);
  assert.deepEqual(
    moved.stripAgents!.ids,
    agents.slice(3, 9).map((view) => view.id),
  );
  // past the end it stops at the last full window
  const far = { ...s, stripStart: 50 };
  renderScreen(far, 100, 40);
  assert.deepEqual(
    far.stripAgents!.ids,
    agents.slice(4).map((v) => v.id),
  );
  // unset, the window shows the selection
  const picked = { ...s, selectedAgent: agents[8]!.id };
  renderScreen(picked, 100, 40);
  assert.ok(picked.stripAgents!.ids.includes(agents[8]!.id));
  // six or fewer: nothing to scroll
  const few = state({ subagents: agents.slice(0, 3) });
  renderScreen(few, 100, 40);
  assert.equal(few.stripAgents!.scrollable, false);
});

test('a background subagent job row shows its tokens, and counts past a million read as M', () => {
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(12_345), '12.3k');
  assert.equal(formatTokens(7_824_000), '7.8M');
  assert.equal(formatTokens(59_541_800), '59.5M');
  const job = {
    id: 'j4',
    kind: 'agent',
    title: 'general-purpose: rewrite the modules',
    status: 'running',
    started: Date.now() - 3_594_000,
    detail: 'Write(src/cex_core/index.ts)',
    outputPath: '/nowhere',
  } as unknown as Job;
  const [row] = jobRows([job], {
    width: 120,
    tokens: new Map([['j4', 7_824_000]]),
  }).map(stripAnsi);
  assert.match(row!, /Write\(src\/cex_core\/index\.ts\)/);
  assert.match(row!, /59m 54s · 7\.8M tokens $/);
  const [plain] = jobRows([{ ...job, kind: 'shell' } as Job], {
    width: 120,
  }).map(stripAnsi);
  assert.doesNotMatch(plain!, /tokens/);
});

test("a background job's row counts the tokens of every subagent that worked under it", () => {
  const job = {
    id: 'j4',
    kind: 'agent',
    title: 'general-purpose: research',
    status: 'running',
    started: Date.now() - 60_000,
    detail: 'working',
    outputPath: '/nowhere',
  } as unknown as Job;
  const rows = renderScreen(
    state({
      jobs: [job],
      subagents: [
        agent(1, { jobId: 'j4', background: true, tokens: 1200 }),
        agent(2, { jobId: 'j4', background: true, tokens: 3400 }),
      ],
    }),
    120,
    40,
  ).map(stripAnsi);
  const row = rows.find((line) => line.includes('j4'))!;
  assert.match(row, /4\.6k tokens/);
});

test('a notice sits after the message it came after, not under everything that followed', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'first question' },
    { id: 'a1', role: 'assistant', content: 'first answer' },
    { id: 'u2', role: 'user', content: 'second question' },
    { id: 'a2', role: 'assistant', content: 'second answer' },
  ];
  const rows = transcriptRows(
    state({
      messages,
      notices: ['between the turns', 'New session circle-1', 'no anchor'],
      noticeAnchors: ['a1', '', undefined],
    }),
    80,
  ).map(stripAnsi);
  const at = (text: string): number =>
    rows.findIndex((row) => row.includes(text));
  assert.ok(at('New session circle-1') < at('first question'));
  assert.ok(at('first answer') < at('between the turns'));
  assert.ok(at('between the turns') < at('second question'));
  assert.ok(at('second answer') < at('no anchor'));
  // an anchor whose message is not shown (an undone turn) falls back to the end
  const hidden = transcriptRows(
    state({
      messages: messages.slice(0, 2),
      notices: ['from later'],
      noticeAnchors: ['a2'],
    }),
    80,
  ).map(stripAnsi);
  assert.ok(
    hidden.findIndex((row) => row.includes('from later')) >
      hidden.findIndex((row) => row.includes('first answer')),
  );
});

test('the mouse lights the strip row and the page button under it, and repaints only when that changes', async (t) => {
  const s = await subagents(t, ['task a', 'task b']);
  await until(() => s.running() === 2);
  s.frame();
  const strip = s.app.state.stripAgents!;
  const before = s.paints();
  s.mouse('move', 3, 10, strip.row + 1);
  assert.equal(s.app.state.hoverAgent, strip.ids[1]);
  assert.equal(s.paints(), before + 1);
  s.mouse('move', 3, 30, strip.row + 1);
  assert.equal(s.paints(), before + 1, 'the same row: no repaint');
  const rows = s.frame();
  assert.ok(rows[strip.row + 1]!.includes(palette().sel_bg.slice(2, -1)));
  assert.ok(!/\x1b\[[\d;]*48;/.test(rows[strip.row]!), 'the other row is bare');
  s.mouse('move', 3, 10, 1);
  assert.equal(s.app.state.hoverAgent, undefined);
  // on a subagent's page, the band's buttons light up under the mouse too
  s.mouse('press', 0, 10, strip.row);
  assert.equal(s.app.state.agentDetail?.id, strip.ids[0]);
  s.frame();
  const band = s.app.state.pageButtons!;
  const [start, , action] = band.spans[0]!;
  s.mouse('move', 3, start + 1, band.row);
  assert.equal(s.app.state.hoverButton, action);
  assert.ok(s.frame()[band.row]!.includes(palette().sel_bg.slice(2, -1)));
});

test('the wheel over a strip with folded subagents moves the strip and leaves the conversation where it is', async (t) => {
  const s = await subagents(
    t,
    Array.from({ length: 8 }, (_, index) => `task ${index}`),
  );
  await until(() => s.running() === 8);
  s.frame();
  const strip = s.app.state.stripAgents!;
  assert.equal(strip.scrollable, true);
  const first = strip.ids;
  s.mouse('wheel', 1, 10, strip.row + 2);
  s.frame();
  assert.equal(s.app.state.scroll, 0);
  assert.deepEqual(s.app.state.stripAgents!.ids.slice(0, -1), first.slice(1));
  s.mouse('wheel', 0, 10, strip.row + 2);
  s.frame();
  assert.deepEqual(s.app.state.stripAgents!.ids, first);
  // a key that moves the selection takes the window back to it
  s.mouse('wheel', 1, 10, strip.row + 2);
  s.key('down');
  s.frame();
  assert.equal(s.app.state.stripStart, undefined);
  assert.ok(s.app.state.stripAgents!.ids.includes(s.app.state.selectedAgent!));
});

test('two wheel reports over the strip in one burst move it two rows', async (t) => {
  const s = await subagents(
    t,
    Array.from({ length: 8 }, (_, index) => `task ${index}`),
  );
  await until(() => s.running() === 8);
  s.frame();
  const strip = s.app.state.stripAgents!;
  assert.equal(strip.scrollable, true);
  const first = strip.ids;
  const down = `\x1b[<65;11;${strip.row + 3}M`;
  const before = s.paints();
  s.ui.dataListener(down + down);
  assert.equal(s.paints() - before, 1);

  assert.equal(s.app.state.scroll, 0);
  assert.deepEqual(s.app.state.stripAgents!.ids.slice(0, -2), first.slice(2));
});

test("a subagent's card names it, and its record keeps esc and ← → while the card waits", async (t) => {
  const s = await subagents(t, ['write the notes', 'task b']);
  await until(() => Boolean(s.app.state.dialog) && s.running() === 2);
  const asker = s.app.state.subagents!.find((view) =>
    view.description.includes('write'),
  )!;
  const name = `general-purpose·${asker.id.replace(/[^0-9A-Za-z]/g, '').slice(-8)}`;
  assert.equal(
    s.app.state.dialog!.title,
    `${name} · Write needs your permission`,
  );
  s.frame();
  const strip = s.app.state.stripAgents!;
  const focus = s.app.state.dialog!.focus;
  // open a record with the mouse while the card waits
  s.mouse('press', 0, 10, strip.row);
  const opened = s.app.state.agentDetail!.id;
  s.key('right');
  assert.notEqual(s.app.state.agentDetail?.id, opened, '→ moves to the next');
  assert.equal(s.app.state.dialog!.focus, focus, 'the card did not move');
  s.key('escape');
  assert.equal(s.app.state.agentDetail, undefined, 'esc left the record');
  assert.ok(s.app.state.dialog, 'and did not answer the card');
  assert.equal(s.app.state.selectedAgent, undefined);
  // a letter on the record only leaves it
  s.mouse('press', 0, 10, strip.row);
  s.key('1', '1');
  assert.equal(s.app.state.agentDetail, undefined);
  assert.ok(s.app.state.dialog, 'a digit on the page did not approve');
  // with the record closed, the card has the keys again
  s.key('1', '1');
  await until(() => !s.app.state.dialog);
  s.release();
  await s.turn;
});

test('leaving a record opened with the mouse clears the selection; one opened from the strip goes back to it', async (t) => {
  const s = await subagents(t, ['task a', 'task b']);
  await until(() => s.running() === 2);
  s.frame();
  const strip = s.app.state.stripAgents!;
  const detail = (): string | undefined => s.app.state.agentDetail?.id;
  const selected = (): string | undefined => s.app.state.selectedAgent;
  s.mouse('press', 0, 10, strip.row + 1);
  assert.equal(detail(), strip.ids[1]);
  s.key('escape');
  s.frame();
  assert.equal(detail(), undefined);
  assert.equal(selected(), undefined);
  s.key('down');
  s.key('enter');
  assert.equal(detail(), strip.ids[0]);
  s.key('escape');
  s.frame();
  assert.equal(detail(), undefined);
  assert.equal(selected(), strip.ids[0], 'back on the strip');
  // once its subagent ends, the selection goes and nothing is left in the strip
  s.release();
  await s.turn;
  s.frame();
  assert.equal(selected(), undefined);
  assert.equal(s.app.state.stripAgents, undefined);
});

test('a notice keeps its place when the next turn adds messages under it', async (t) => {
  bigScreen(t);
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  const model = new ScriptedModel([
    reply('first answer'),
    reply('second answer'),
  ]);
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  await app.attach({
    workspace: root,
    home: root,
    settings,
    model,
    headless: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.input.close();
    await app.runtime?.close();
  });
  ui.notice('before anything');
  await app.runtime!.harness.run('first question');
  ui.notice('Signed out · credentials cleared');
  await app.runtime!.harness.run('second question');
  ui.repaint();
  const plain = rendered.map(stripAnsi);
  const at = (text: string): number =>
    plain.findIndex((row) => row.includes(text));
  assert.ok(at('before anything') < at('first question'));
  assert.ok(at('first answer') < at('Signed out'));
  const body = plain.slice(app.state.viewport!.top);
  assert.ok(
    body.findIndex((row) => row.includes('Signed out')) <
      body.findIndex((row) => row.includes('second question')),
    plain.join('\n'),
  );
});

test('a background subagent job shows its step as a tool row does, not the raw call', async (t) => {
  const root = scratch(t);
  let seen: string | undefined;
  let runtime!: AgentRuntime;
  // The conversation and its background subagent ask at the same time: each gets its own replies, whoever asks first
  const parent = [
    reply('', [
      {
        id: 'bg',
        name: 'task',
        args: {
          description: 'write the notes',
          subagent_type: 'general-purpose',
          background: true,
        },
      },
    ]),
    reply('Started.'),
  ];
  const child: (
    ReturnType<typeof reply> | (() => Promise<ReturnType<typeof reply>>)
  )[] = [
    reply('', [
      {
        id: 'w',
        name: 'write_file',
        args: { file_path: 'notes/a.md', content: 'line one\nline two' },
      },
    ]),
    async () => {
      seen = runtime.jobs.list()[0]?.detail;
      return reply('wrote it');
    },
  ];
  const model = new ScriptedModel(
    Array.from({ length: 4 }, () => async (request: ModelRequest) => {
      const fromChild = request.messages.some(
        (message) =>
          message.role === 'user' && message.content === 'write the notes',
      );
      const next = (fromChild ? child : parent).shift()!;
      return (
        typeof next === 'function' ? await next() : next
      ) as ModelResponse;
    }),
  );
  runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('go');
  await until(() => seen !== undefined);
  assert.equal(seen, 'Write(notes/a.md)');
});

test('the plan box has nothing behind its steps, and its frame is the input box’s resting colour', () => {
  for (const [fg, bg] of [DEFAULT_DARK, DEFAULT_LIGHT]) {
    setPalette(buildPalette(fg, bg));
    const p = palette();
    const rows = planRows(
      [
        { content: 'read the loader', status: 'completed' },
        { content: 'fix the lookup', status: 'in_progress' },
        { content: 'add a test', status: 'pending' },
      ],
      60,
      0,
      'running',
    );
    for (const row of rows) {
      assert.ok(!/\x1b\[[\d;]*48;/.test(row), JSON.stringify(row));
      assert.ok(row.startsWith(p.faint), JSON.stringify(row));
      assert.ok(!row.includes(p.line), 'not the fainter rule colour');
    }
    // the lamp in the title resets its colour: the rest of the top edge picks `faint`
    // up again instead of turning white (seen on Windows Terminal)
    assert.ok(
      rows[0]!.includes('●' + p.reset + p.faint),
      JSON.stringify(rows[0]),
    );
    const idle = loopFrame(60, {});
    assert.ok(idle.top.startsWith(p.faint));
  }
  setPalette(buildPalette(...DEFAULT_DARK));
});

test('a row whose marker is a lamp keeps its tint after the lamp', () => {
  const p = palette();
  const rows = transcriptRows(
    state({
      userShells: [
        {
          id: 'shell',
          sessionId: 'session',
          command: 'ls -la',
          output: 'a\nb',
          status: 'done',
          exitCode: 0,
        },
      ],
    } as Partial<ScreenState>),
    60,
  );
  const row = rows.find((line) => line.includes('execute(ls -la)'))!;
  const after = row.slice(row.indexOf('●') + 1);
  assert.ok(after.startsWith(p.reset), JSON.stringify(after));
  assert.ok(
    after.slice(p.reset.length).startsWith(p.write_bg.slice(0, -1)),
    JSON.stringify(after),
  );
});

test('background jobs withhold thinking and retain the last tool step across rounds', async (t) => {
  const root = scratch(t);
  let seenThinking: string | undefined;
  let seenRetained: string | undefined;
  let releaseRound2!: () => void;
  const round2Hold = new Promise<void>((resolve) => {
    releaseRound2 = resolve;
  });
  let runtime!: AgentRuntime;
  const route = async (request: ModelRequest): Promise<ModelResponse> => {
    const first = String(
      request.messages.find((m) => m.role === 'user')?.content,
    );
    const last = request.messages.at(-1)!;
    if (first === 'go')
      return last.role === 'tool'
        ? reply('Started.')
        : reply('', [
            {
              id: 'bg',
              name: 'task',
              args: {
                description: 'background compile',
                subagent_type: 'general-purpose',
                background: true,
              },
            },
          ]);
    if (last.role === 'user') {
      request.token('**Drafting ', true);
      request.token('plan**', true);
      seenThinking = runtime.jobs.list()[0]?.detail;
      return reply('', [
        {
          id: 'w1',
          name: 'write_file',
          args: { file_path: 'notes/a.md', content: 'hello' },
        },
      ]);
    }
    seenRetained = runtime.jobs.list()[0]?.detail;
    await round2Hold;
    return reply('finished bg');
  };
  const model = new ScriptedModel(Array.from({ length: 10 }, () => route));
  runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, async () => {
    releaseRound2();
    await runtime.close();
  });
  await runtime.harness.run('go');
  await until(() => seenRetained !== undefined);
  assert.equal(seenThinking, 'working');
  assert.equal(seenRetained, 'Write(notes/a.md)');
  const [row] = jobRows(runtime.jobs.list(), { width: 120 }).map(stripAnsi);
  assert.match(row!, /Write\(notes\/a\.md\)/);
  releaseRound2();
  await until(() => runtime.jobs.list()[0]?.status === 'done');
});

test('open subagent detail page renders live thinking while main transcript Agent summary stays unchanged', async (t) => {
  bigScreen(t);
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  let entered!: () => void;
  const streamingNow = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = new ScriptedModel([
    reply('', [
      {
        id: 't-live',
        name: 'task',
        args: {
          description: 'inspect manual',
          subagent_type: 'general-purpose',
        },
      },
    ]),
    async (request) => {
      request.token('First thought sentence.\nSecond thought sentence.', true);
      request.token('Draft reply line');
      entered();
      await hold;
      return reply('done');
    },
    reply('Parent done'),
  ]);
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  await app.attach({
    workspace: root,
    home: root,
    settings,
    model,
    headless: true,
  });
  cleanup(t, async () => {
    release();
    ui.off?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    if (ui.renderTimer) clearTimeout(ui.renderTimer);
    ui.input.close();
    await app.runtime!.close();
  });
  const turn = app.runtime!.harness.run('go');
  await streamingNow;
  ui.repaint();
  await until(() => Boolean(app.state.subagents?.length));
  const child = app.state.subagents![0]!;
  // Main transcript Agent(...) folded summary stays unchanged (meta line only, no live thinking row).
  const folded = taskSummaryRows(child, { width: 100, expanded: false }).map(
    stripAnsi,
  );
  assert.equal(folded.length, 1);
  assert.doesNotMatch(folded[0]!, /Thinking|Second thought/);

  // Opening the subagent detail page shows live thinking and streaming reply before llm_end.
  ui.agents.open(child.id);
  ui.repaint();
  const detail = rendered.map(stripAnsi);
  assert.ok(
    detail.some((line) =>
      line.includes('⎿ ∴ Thinking · Second thought sentence. · 48 chars'),
    ),
    detail.join('\n'),
  );
  assert.ok(
    detail.some((line) => line.includes('● Draft reply line')),
    detail.join('\n'),
  );

  // Expanding thinking (ctrl+t) renders the live thinking body on the detail page.
  const expanded = detailRows(app.state.agentDetail!, {
    width: 100,
    expanded: true,
  }).map(stripAnsi);
  assert.ok(
    expanded.some((line) => line.includes('First thought sentence.')),
    expanded.join('\n'),
  );
  release();
  await turn;
});

// One subagent that has asked the model and waits there: from here on only the test
// sends its events, on the runtime's own bus, as the runtime forwards them.
async function heldSubagent(t: Parameters<typeof scratch>[0]) {
  const s = await subagents(t, ['task a']);
  await until(() => s.model.requests.length === 2 && s.running() === 1);
  s.frame();
  const id = s.app.state.subagents![0]!.id;
  const emit = (kind: EventKind, payload: Record<string, unknown> = {}) =>
    s.runtime.bus.emit(kind, {
      payload,
      tags: { subagent: id, name: 'general-purpose' },
    });
  const stripRow = (): string =>
    stripAnsi(s.rows()[s.app.state.stripAgents!.row]!);
  return { ...s, id, emit, stripRow };
}

test("a subagent's tokens and progress draw nothing while nothing shown changes", async (t) => {
  const s = await heldSubagent(t);
  s.emit('llm_token', { text: '**Reading the notes**\n', thinking: true });
  s.frame();
  assert.match(s.stripRow(), /task a/);
  assert.doesNotMatch(s.stripRow(), /Reading the notes/);
  const version = s.ui.activityVersion;
  const paints = s.paints();
  let stats = 0;
  const stat = s.runtime.stats.bind(s.runtime);
  s.runtime.stats = () => {
    stats++;
    return stat();
  };
  for (let i = 0; i < 100; i++) {
    s.emit('llm_token', { text: `looking at part ${i} `, thinking: true });
    s.emit('llm_token', { text: `answer ${i} ` });
    s.emit('tool_progress', { id: 'call', text: `${i} of 100` });
  }
  assert.equal(s.ui.renderQueued, false, 'no frame was asked for');
  assert.equal(s.paints(), paints);
  assert.equal(stats, 0);
  assert.equal(s.ui.activityVersion, version, 'the rows were not rebuilt');
  // what they carried is kept, for the page when it opens
  const kept = s.ui.agentActivity.get(s.id);
  assert.equal(kept.activity, 'working');
  assert.match(kept.tracker.thinking, /Reading the notes/);
  assert.match(kept.tracker.thinking, /looking at part 99 $/);
  assert.match(kept.streaming, /answer 99 $/);
  s.ui.agents.open(s.id);
  const page = s.frame().map(stripAnsi);
  assert.ok(
    page.some((row) => row.includes('answer 99')),
    page.join('\n'),
  );
});

test('a thinking heading remains private until the record opens', async (t) => {
  const s = await heldSubagent(t);
  s.emit('llm_token', {
    text: '**Reading the notes**\nfirst ',
    thinking: true,
  });
  s.frame();
  const before = s.paints();
  s.emit('llm_token', { text: '\n**Writing the ', thinking: true });
  assert.equal(s.ui.renderQueued, false, 'a heading not yet closed');
  s.emit('llm_token', { text: 'answer**', thinking: true });
  assert.equal(s.ui.renderQueued, false);
  assert.equal(s.paints(), before);
  assert.match(s.stripRow(), /task a/);
  assert.doesNotMatch(s.stripRow(), /Writing the answer/);
  // The detail page still owns the complete stream.
  s.ui.agents.open(s.id);
  assert.match(
    s.frame().map(stripAnsi).join('\n'),
    /Writing the answer|Reading the notes/,
  );
  const version = s.ui.activityVersion;
  s.emit('llm_token', { text: 'Draft reply line' });
  assert.equal(s.ui.activityVersion, version + 1);
  assert.equal(s.ui.renderQueued, true);
  const shown = s.paints();
  await until(() => s.paints() > shown);
  assert.ok(
    s.rows().some((row) => stripAnsi(row).includes('● Draft reply line')),
    s.rows().map(stripAnsi).join('\n'),
  );
});

test('a new tool step leaves the title stable and reaches the open record', async (t) => {
  const s = await heldSubagent(t);
  const before = s.paints();
  s.emit('tool_start', {
    id: 'read-b',
    name: 'read_file',
    args: { file_path: 'notes/b.md' },
  });
  assert.equal(s.ui.agentActivity.get(s.id).activity, 'Read(notes/b.md)');
  assert.equal(s.paints(), before, 'not drawn at once');
  assert.equal(s.ui.renderQueued, true);
  await until(() => s.paints() > before);
  assert.match(s.stripRow(), /task a/);
  assert.doesNotMatch(s.stripRow(), /Read\(notes\/b\.md\)/);
});

test('an unchanged step does not rebuild the list', async (t) => {
  const s = await heldSubagent(t);
  const version = s.ui.activityVersion;
  const step = {
    id: 'read-b',
    name: 'read_file',
    args: { file_path: 'notes/b.md' },
  };
  s.emit('tool_start', step);
  s.frame();
  s.emit('tool_start', step);
  assert.equal(s.ui.activityVersion, version + 1);
  let lists = 0;
  const list = s.runtime.store.descendants.bind(s.runtime.store);
  s.runtime.store.descendants = (parent: string) => {
    lists++;
    return list(parent);
  };
  s.frame();
  assert.equal(lists, 0);
  assert.match(s.stripRow(), /task a/);
  assert.doesNotMatch(s.stripRow(), /Read\(notes\/b\.md\)/);
});

test('a step of one subagent reads its messages alone, and the titles are hidden in one call', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  const main = store.create(root, 'scripted', 'main');
  const answer = (content: string, tokens = 0): Message => ({
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    usage: { ...emptyUsage(), output_tokens: tokens },
  });
  store.append(main.id, [answer('hello')]);
  let made = 0;
  const make = (title: string, parent = main.id): string => {
    // Those of one millisecond are listed by id
    const name = 'circle-' + String(++made).padStart(8, '0');
    const { id } = store.create(root, 'scripted', title, name, parent);
    store.append(id, [answer('step', 10)]);
    return id;
  };
  const first = make('helper: read the first-value');
  const nested = make('helper: nested', first);
  const others = Array.from({ length: 20 }, (_, n) => make('helper: ' + n));
  store.close();
  const app = new SessionApp(root, root, trustFolder(defaultSettings(), root));
  const ui = app as any;
  ui.screen.render = () => {};
  await app.attach({
    workspace: root,
    home: root,
    session: main.id,
    settings: trustFolder(defaultSettings(), root),
    model: new ScriptedModel([]),
    headless: true,
  });
  const runtime = app.runtime!;
  cleanup(t, async () => {
    ui.off?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    if (ui.renderTimer) clearTimeout(ui.renderTimer);
    ui.input.close();
    await runtime.close();
  });
  const shown = () => {
    ui.repaint();
    return app.state.subagents!;
  };
  // Each is followed by its own subagents, the order the store lists them in
  assert.deepEqual(
    shown().map((agent) => agent.id),
    [first, nested, ...others],
  );
  let hidden = 0;
  const redact = runtime.redact;
  (runtime as any).redact = (...args: Parameters<typeof redact>) => {
    hidden++;
    return redact(...args);
  };
  const read: string[] = [];
  const messages = runtime.store.messages.bind(runtime.store);
  runtime.store.messages = (id, head) => {
    read.push(id);
    return messages(id, head);
  };
  runtime.store.append(others[4]!, [answer('one more', 5)]);
  const after = shown();
  assert.deepEqual(new Set(read), new Set([main.id, others[4]]));
  assert.equal(hidden, 1);
  assert.equal(after.find((agent) => agent.id === others[4])!.tokens, 15);
  assert.equal(after.find((agent) => agent.id === others[5])!.tokens, 10);

  // A title, a summary and a new subagent show with the next write, whoever it is of
  runtime.store.rename(others[5]!, 'helper: renamed');
  runtime.store.saveAgentSummary(others[6]!, 'helper: 6', 'in short');
  const late = runtime.store.create(root, 'scripted', 'late', undefined, first);
  const changed = shown();
  assert.deepEqual(
    changed.map((agent) => agent.id),
    [first, nested, late.id, ...others],
  );
  assert.equal(changed[8]!.description, 'helper: renamed');
  assert.equal(changed[9]!.summary, 'in short');
  assert.equal(changed[2]!.state, 'interrupted');

  // Saved after the rows were made: hidden at the next rebuild, with nothing of the subagent written
  assert.equal(changed[0]!.description, 'helper: read the first-value');
  saveSecret(root, 'TOKEN', 'first-value');
  ui.activityVersion++;
  assert.equal(shown()[0]!.description, 'helper: read the %TOKEN%');
  runtime.store.delete(first);
  assert.deepEqual(
    shown().map((agent) => agent.id),
    others,
  );
});

test('a background job update draws on the next frame', async (t) => {
  const s = await heldSubagent(t);
  let log: ((text: string) => void) | undefined;
  s.runtime.jobs.startCall(
    'fetch the pages',
    { sessionId: s.runtime.session.id, startedBy: 'model' },
    (signal, report) => {
      log = report;
      return new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve('stopped')),
      );
    },
  );
  await until(() => log !== undefined);
  s.frame();
  const before = s.paints();
  log!('page 2 of 3');
  assert.equal(s.paints(), before, 'not drawn at once');
  assert.equal(s.ui.renderQueued, true);
  await until(() => s.paints() > before);
  assert.ok(
    s.rows().some((row) => stripAnsi(row).includes('page 2 of 3')),
    s.rows().map(stripAnsi).join('\n'),
  );
});

test('a background agent opens from its title in the strip and keeps its live thought inside the record', async (t) => {
  const s = await subagents(t, ['Please check the demo address'], true);
  await until(() => s.model.requests.length >= 3 && s.running() === 1);
  const child = s.runtime.store.children(s.runtime.session.id)[0]!;
  s.runtime.bus.emit('llm_token', {
    payload: { text: '**Hidden background detail**', thinking: true },
    tags: { subagent: child.id, name: 'general-purpose' },
  });
  s.frame();
  const jobs = s.app.state.stripJobs!;
  assert.ok(jobs);
  assert.deepEqual(jobs.agents, [child.id]);
  assert.match(stripAnsi(s.rows()[jobs.row]!), /check the demo address/);
  assert.doesNotMatch(
    s.rows().map(stripAnsi).join('\n'),
    /Hidden background detail/,
  );
  s.mouse('press', 0, 8, jobs.row);
  assert.equal(s.app.state.agentDetail?.id, child.id);
  assert.match(s.frame().map(stripAnsi).join('\n'), /Hidden background detail/);
  s.key('escape');
  assert.doesNotMatch(
    s.frame().map(stripAnsi).join('\n'),
    /Hidden background detail/,
  );
  s.release();
  await s.turn;
});

test('a completed task remaps the cached row when the child and its title arrive separately', () => {
  const description =
    'Please examine the empty index in a synthetic test fixture and list the relevant records';
  const messages: Message[] = [
    {
      id: 'a',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'task', name: 'task', args: { description } }],
    },
    {
      id: 't',
      role: 'tool',
      tool_call_id: 'task',
      name: 'task',
      content: 'completed',
    },
  ];
  const child = agent(1, {
    description: 'general-purpose: ' + description,
    state: 'done',
    tokens: 9,
  });
  const links = new Map<number, string>();
  const rows = (subagents: SubagentView[]) =>
    transcriptRows(state({ messages, subagents }), 100, undefined, links).map(
      stripAnsi,
    );
  rows([]);
  assert.equal(links.size, 0);
  const before = rows([child]);
  assert.ok(before.some((row) => row.includes('9 tokens')));
  const [[at, id]] = Array.from(links) as [[number, string]];
  assert.equal(id, child.id);
  assert.match(before[at]!, /Agent\(examine the empty index/);
  child.summary = 'Index review';
  assert.match(rows([child])[at]!, /Agent\(Index review\)/);
  links.clear();
  assert.match(rows([child])[at]!, /Agent\(Index review\)/);
  assert.equal(links.get(at), child.id);
});

test('clicking the second of two task summaries opens its own record', async (t) => {
  const s = await subagents(t, ['task one', 'task two']);
  await until(() => s.running() === 2);
  const rows = s.frame().map(stripAnsi);
  const target = rows.findIndex((row) => row.includes('Agent(task two)'));
  assert.ok(target >= 0);
  s.mouse('press', 0, 8, target);
  assert.equal(
    s.app.state.agentDetail?.description,
    'general-purpose: task two',
  );
  s.key('escape');
  assert.equal(s.app.state.agentDetail, undefined);
  s.release();
  await s.turn;
});

test('scrolling an agent record reuses completed calls and rewraps them when width or theme changes', () => {
  const orig = palette();
  let reads = 0;
  const messages: Message[] = [];
  for (let n = 0; n < 90; n++) {
    const id = 'tool-' + n;
    messages.push(
      {
        role: 'assistant',
        id: 'q' + n,
        content: '',
        thinking: 'Notes ' + n,
        tool_calls: [{ id, name: 'mcp__fixture__check', args: {} }],
      },
      {
        id: 'a' + n,
        role: 'tool',
        tool_call_id: id,
        get content() {
          reads++;
          return '{"status":"accepted"}';
        },
      },
    );
  }
  const view = agent(1, { messages });
  const draw = (width = 100, expanded = false) =>
    detailRows(view, { width, expanded, now: 100000 });
  try {
    const first = draw();
    assert.ok(reads >= 90);
    const after = reads;
    for (let i = 0; i < 6; i++) assert.deepEqual(draw(), first);
    assert.equal(reads, after);
    view.liveThinking = 'A new thought';
    view.liveStreaming = 'New answer';
    assert.ok(draw(100, true).map(stripAnsi).join('\n').includes('New answer'));
    assert.equal(reads, after);
    draw(65);
    assert.ok(reads > after);
    const narrow = reads;
    setPalette(buildPalette(...DEFAULT_LIGHT));
    draw(65);
    assert.ok(reads > narrow);
    const light = reads;
    view.messages = [
      ...view.messages,
      {
        id: 'last',
        role: 'assistant',
        content: '',
        tool_calls: [{ name: 'ls', id: 'late', args: {} }],
      },
    ];
    draw(65);
    assert.equal(reads, light);
    view.messages = [
      ...view.messages,
      { id: 'return', role: 'tool', content: 'changed', tool_call_id: 'late' },
    ];
    assert.ok(draw(65).map(stripAnsi).join('\n').includes('changed'));
    assert.equal(reads, light);
  } finally {
    setPalette(orig);
  }
});
test('streaming into the open record does not walk every child session', async (t) => {
  const s = await heldSubagent(t);
  const strip = s.app.state.stripAgents!;
  s.mouse('press', 0, 8, strip.row);
  s.frame();
  assert.equal(s.app.state.agentDetail?.id, s.id);
  let visits = 0;
  const children = s.runtime.store.children.bind(s.runtime.store);
  s.runtime.store.children = (parent: string) => {
    visits++;
    return children(parent);
  };
  s.emit('llm_token', { text: 'live token' });
  s.frame();
  assert.ok(s.rows().map(stripAnsi).join('\n').includes('live token'));
  assert.equal(visits, 0);
});

test('the workflow page only lays out its own record and coalesces wheel bursts at both edges', async (t) => {
  const s = await heldSubagent(t);
  const run: import('../src/workflows.js').WorkflowRunView = {
    id: 'w0000000a',
    sessionId: s.runtime.session.id,
    name: 'tasks',
    description: 'suite',
    status: 'running',
    script: 'suite.js',
    phases: [{ title: 'check' }],
    logs: [],
    started: Date.now(),
    agents: Array.from({ length: 90 }, (_, index) => ({
      index,
      label: 'test',
      phase: 'check',
      state: 'done',
      attempt: 1,
      endings: [],
      tokens: 0,
      result: Array.from({ length: 100 }, (_, i) => 'line ' + i).join('\n'),
    })),
  };
  const { workflowPageState } = await import('../src/tui/workflow_page.js');
  const call = { name: 'read_file', id: 'read', args: { file_path: 'file' } };
  let reads = 0;
  const parent = state({
    messages: [
      { id: 'request', role: 'assistant', content: '', tool_calls: [call] },
      {
        id: 'result',
        role: 'tool',
        tool_call_id: 'read',
        get content() {
          reads++;
          return 'parent data';
        },
      },
    ],
    workflowRuns: [run],
    workflowPage: workflowPageState(run.id),
  });
  renderScreen(parent, 120, 50);
  assert.equal(reads, 0);
  parent.workflowPage = undefined;
  renderScreen(parent, 120, 50);
  assert.ok(reads > 0);
  s.runtime.workflowRunViews = () => [run];
  s.app.state.workflowPage = {
    ...workflowPageState(run.id),
    view: 'agents',
    listTop: 0,
    agent: 0,
  };
  s.frame();
  const y = s.app.state.workflowView!.top + 2;
  const wheel = (x: number, down: boolean) =>
    `\x1b[<${down ? 65 : 64};${x + 1};${y + 1}M`;
  const before = s.paints();
  s.ui.dataListener(wheel(6, true).repeat(3));
  assert.equal(s.paints(), before + 1);
  assert.equal(s.app.state.workflowView!.page.listAt, 9);
  s.ui.dataListener(wheel(6, true).repeat(40) + wheel(6, false));
  const page = s.app.state.workflowView!.page;
  assert.equal(page.listAt, page.listLast - 3);
  const recordX = page.wheels.find((w) => w.moves === 'record')!.from + 1;
  s.ui.dataListener(wheel(recordX, false).repeat(80) + wheel(recordX, true));
  assert.equal(
    s.app.state.workflowPage!.recordBack,
    s.app.state.workflowView!.page.recordLast - 3,
  );
  assert.equal(s.app.state.scroll, 0);
});
