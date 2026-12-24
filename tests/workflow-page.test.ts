// A workflow run's page as it is drawn: the band, the two columns, what answers a click, on a dark and a light palette.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../src/ink/theme.js';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import type { SubagentView } from '../src/tui/subagents.js';
import { jobRows } from '../src/tui/strip_rows.js';
import {
  workflowAgentOrder,
  workflowListing,
  workflowPage,
  workflowPageState,
} from '../src/tui/workflow_page.js';
import {
  workflowPhases,
  type WorkflowAgentView,
  type WorkflowRunView,
} from '../src/workflows.js';
import { stepName } from '../src/workflow_step.js';
import type { Job } from '../src/jobs.js';

const NOW = 1_800_000_000_000;
function agent(
  index: number,
  phase: string,
  label: string,
  state: WorkflowAgentView['state'],
  extra: Partial<WorkflowAgentView> = {},
): WorkflowAgentView {
  return {
    index,
    phase,
    label,
    state,
    attempt: 1,
    endings: [],
    tokens: 1000 * (index + 1),
    ...(state === 'queued' ? {} : { started: NOW - 600_000 + index * 10_000 }),
    ...(state === 'running' || state === 'queued'
      ? {}
      : { ended: NOW - 60_000 + index * 1000 }),
    ...extra,
  };
}
/** A run in its second phase: one writer done, one failed and sent again, one running, one waiting. */
function run(titles = ['Find', 'Write', 'Audit']): WorkflowRunView {
  const [find, write, audit] = titles as [string, string, string];
  return {
    id: 'w0000000a',
    sessionId: 'conversation',
    name: 'compile',
    description: 'Compile the cases',
    status: 'running',
    phases: [
      { title: find, total: 2 },
      { title: write, total: 4 },
      { title: audit, total: 4 },
    ],
    agents: [
      agent(0, find, 'find 1', 'done', { result: 'found' }),
      agent(1, find, 'find 2', 'done', { result: 'found' }),
      agent(2, write, 'write 1', 'done', { result: 'written', session: 's2' }),
      agent(3, write, 'write 2', 'failed', { error: '429 slow down' }),
      agent(4, write, 'write 2', 'running', {
        attempt: 2,
        endings: ['stalled'],
      }),
      agent(5, write, 'write 3', 'running'),
      agent(6, write, 'write 4', 'queued'),
    ],
    logs: ['started 4 cases'],
    started: NOW - 900_000,
    script: 'compile.js',
    job: 'j1',
  };
}
const text = (rows: string[]): string[] => rows.map((row) => stripAnsi(row));

for (const [name, colours] of [
  ['dark', DEFAULT_DARK],
  ['light', DEFAULT_LIGHT],
] as const)
  test(`on a ${name} background the phases view is a band and two lists, each row the screen's width`, () => {
    setPalette(buildPalette(...colours));
    for (const titles of [undefined, ['重组', '编写', '审计']]) {
      const state = { ...workflowPageState('w0000000a'), phase: 1 };
      for (const width of [72, 100, 140]) {
        const page = workflowPage(run(titles), state, {
          width,
          height: 10,
          now: NOW,
        });
        assert.equal(page.rows.length, 10);
        for (const row of [...page.band, ...page.rows])
          assert.equal(stringWidth(stripAnsi(row)), width, stripAnsi(row));
      }
    }
    const page = workflowPage(
      run(),
      { ...workflowPageState('w0000000a'), phase: 1 },
      { width: 140, height: 10, now: NOW },
    );
    const [band, said] = text(page.band);
    // done of what the phases will run: the script said 2, 4 and 4, and Write has started a fifth
    assert.match(
      band!,
      /^ ● j1 workflow compile {2}███░{9} 3\/11 · running · ↑28\.0k · 15m 0s +show all {4}stop {4}main {2}$/,
    );
    assert.equal(said!.trim(), 'started 4 cases');
    const rows = text(page.rows);
    // Write has started more than the script said, so that is its number; Find says how many of its two are started
    assert.match(
      rows[0]!,
      /^ {3}phases +Write · 5 agents · 2 running · 1 waiting · 1 failed +type to search $/,
    );
    assert.match(
      text(
        workflowPage(
          { ...run(), agents: run().agents.slice(0, 1) },
          workflowPageState('w0000000a'),
          { width: 140, height: 10, now: NOW },
        ).rows,
      )[0]!,
      /^ {3}phases +Find · 1 of 2 agents +type to search $/,
    );
    // the phase in focus starts with >; a phase with no agent yet has its count and no lamp
    assert.match(rows[1]!, /^ {3}● Find +2\/2 /);
    assert.match(rows[2]!, /^ > ● Write +1\/5 · 1 failed /);
    assert.match(rows[3]!, /^ {5}Audit +0\/4 /);
    // the phase's agents: those running first, the oldest first, then failed, waiting, done
    assert.deepEqual(
      rows.slice(1, 6).map((row) => row.slice(32).trim().split(/ {2,}/)[0]),
      [
        '● write 2 #2 (retry 1)',
        '● write 3',
        '● write 2 #1',
        'write 4',
        '● write 1',
      ],
    );
    assert.match(rows[3]!, /429 slow down +8m 33s · 4\.0k tokens $/);
    assert.match(rows[4]!, /write 4 +waiting +$/);
    assert.deepEqual(page.order, [4, 5, 3, 6, 2]);
    // the lamps are the palette's: yellow running, red failed, green done
    const p = palette();
    assert.ok(page.rows[3]!.includes(p.red.slice(2, -1)));
    assert.ok(page.rows[5]!.includes(p.green.slice(2, -1)));
  });

test('a step whose name says that it is being done says so only while it runs', () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const label = '正在审核 06 号';
  const steps: WorkflowRunView = {
    ...run(),
    phases: [{ title: 'Audit' }],
    agents: (
      ['running', 'failed', 'queued', 'stopped', 'done', 'cached'] as const
    ).map((state, index) => agent(index, 'Audit', `${label} ${index}`, state)),
  };
  const page = (state: Partial<ReturnType<typeof workflowPageState>>) =>
    workflowPage(
      steps,
      { ...workflowPageState('w0000000a'), ...state },
      { width: 140, height: 12, now: NOW },
    );
  assert.deepEqual(
    text(page({}).rows)
      .slice(1, 7)
      .map((row) => row.slice(32).trim().split(/ {2,}/)[0]),
    [
      '● 正在审核 06 号 0',
      '● 审核 06 号 1',
      '审核 06 号 2',
      '审核 06 号 3',
      '● 审核 06 号 5',
      '● 审核 06 号 4',
    ],
  );
  // The band over an agent's record has the name as its row has it
  const over = (index: number) =>
    stripAnsi(page({ view: 'agents', agent: index }).band[0]!);
  assert.match(over(0), / ● 正在审核 06 号 0 \(/);
  assert.match(over(4), / ● 审核 06 号 4 \(/);
  // The search still finds a step by the name its script gave it
  assert.deepEqual(page({ query: '正在审核' }).order, [0, 1, 2, 3, 5, 4]);
  // A name that is nothing but the word stays, and so does one that has it further on
  assert.equal(stepName('正在', false), '正在');
  assert.equal(stepName('检查正在运行的程序', false), '检查正在运行的程序');
});

test('a label too long for its column is cut in the middle, so the id at its end stays, and the row keeps its width', () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const one = run(['重组', '编写', '审计']);
  for (const agent of one.agents)
    agent.label =
      agent.label.replace('write', '编写') +
      ' · 99000000000000100' +
      agent.index;
  const page = workflowPage(
    one,
    { ...workflowPageState(one.id), view: 'agents', phase: 1, agent: 3 },
    { width: 100, height: 10, now: NOW },
  );
  const rows = text(page.rows);
  const focused = rows.find((row) => row.startsWith(' > '))!;
  // the start of the label, the end of its id and the send, then its time, in the list's 34 columns
  assert.match(focused, /^ > ● 编写 2 · 9…0000001003 +8m 33s /);
  assert.equal(
    stringWidth(focused.slice(0, focused.indexOf('8m 33s') + 7)),
    34,
  );
  // in the phases view the name column is as wide as the longest name
  const wide = text(
    workflowPage(
      one,
      { ...workflowPageState(one.id), phase: 1 },
      { width: 140, height: 10, now: NOW },
    ).rows,
  );
  assert.match(wide[1]!, /● 编写 2 · 990000000000001004 \(retry 1\) {2}/);
});

test('rows and buttons of the page answer a click where they are drawn, and the one under the mouse sits on sel_bg', () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const state = { ...workflowPageState('w0000000a'), phase: 1 };
  const page = workflowPage(run(), state, { width: 120, height: 10, now: NOW });
  const band = stripAnsi(page.band[0]!);
  const at = (key: string) => page.hits.find((hit) => hit.key === key)!;
  assert.equal(
    band.slice(at('button:main').from, at('button:main').to),
    ' main ',
  );
  assert.equal(
    band.slice(at('button:stop').from, at('button:stop').to),
    ' stop ',
  );
  assert.equal(
    band.slice(at('button:filter').from, at('button:filter').to),
    ' show all ',
  );
  assert.equal(at('button:main').band, true);
  // a phase's row is the left list's width, an agent's the right list's
  assert.deepEqual(
    [
      at('phase:0').row,
      at('phase:0').from,
      at('phase:0').to,
      at('phase:0').band,
    ],
    [1, 0, 30, false],
  );
  assert.deepEqual(at('phase:2').action, { kind: 'phase', phase: 2 });
  assert.deepEqual(
    [at('agent:4').row, at('agent:4').from, at('agent:4').to],
    [1, 32, 120],
  );
  assert.deepEqual(at('agent:6').action, { kind: 'agent', agent: 6 });
  assert.deepEqual(page.wheels, [{ from: 32, to: 120, moves: 'list' }]);
  // under the mouse
  const sel = palette().sel_bg.slice(2, -1);
  assert.equal(
    page.rows[1]!.slice(page.rows[1]!.indexOf('write') - 60).includes(sel),
    false,
  );
  const hovered = workflowPage(run(), state, {
    width: 120,
    height: 10,
    now: NOW,
    hover: 'agent:4',
  });
  assert.ok(hovered.rows[1]!.includes(sel));
  const pressed = workflowPage(run(), state, {
    width: 120,
    height: 10,
    now: NOW,
    hover: 'button:main',
  });
  assert.ok(pressed.band[0]!.includes(sel));
});

test('what is typed and the filter leave agents out of the list, and a list longer than the page says what is folded', () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const one = run();
  const write = workflowPhases(one)[1];
  assert.deepEqual(
    workflowAgentOrder(write, 'failed', '').map((agent) => agent.index),
    [3],
  );
  assert.deepEqual(
    workflowAgentOrder(write, 'active', '').map((agent) => agent.index),
    [4, 5, 6],
  );
  // every word typed is in the agent's label, result or error
  assert.deepEqual(
    workflowAgentOrder(write, 'all', 'write 2').map((agent) => agent.index),
    [4, 3],
  );
  assert.deepEqual(
    workflowAgentOrder(write, 'all', 'slow 429').map((agent) => agent.index),
    [3],
  );
  assert.deepEqual(
    workflowListing(one, { phase: 1, filter: 'active', query: '' }),
    { phases: 3, order: [4, 5, 6] },
  );
  const searched = workflowPage(
    one,
    { ...workflowPageState(one.id), phase: 1, query: 'write 2' },
    { width: 120, height: 10, now: NOW },
  );
  const rows = text(searched.rows);
  assert.match(rows[0]!, /search: write 2 $/);
  assert.match(rows[1]!, /Find +0 found /);
  assert.match(rows[2]!, /Write +2 found /);
  // five agents in three rows: the first row says what is above, the last what is folded below
  const short = text(
    workflowPage(
      one,
      { ...workflowPageState(one.id), phase: 1, listTop: 1 },
      { width: 120, height: 4, now: NOW },
    ).rows,
  );
  assert.match(short[1]!.slice(32), /^ {3}↑ 1 more above/);
  assert.match(short[2]!.slice(32), /^ ● write 3/);
  assert.match(short[3]!.slice(32), /^ {3}… \+3 more/);
});

test("with a phase's agents in view the list is on the left and the record of the agent in focus on the right", () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const one = run();
  const writer: SubagentView = {
    id: 's2',
    name: 'workflow',
    description: 'workflow: write the plan for case 1',
    state: 'done',
    started: NOW - 580_000,
    updated: NOW - 58_000,
    tokens: 3000,
    messages: [
      { id: 'm1', role: 'user', content: 'write the plan for case 1' },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        thinking: 'The case needs two blocks.',
        request_model: 'model-a',
        tool_calls: [
          { id: 'c1', name: 'read_file', args: { path: 'task.md' } },
        ],
      },
      {
        id: 'm3',
        role: 'tool',
        content: 'the task',
        tool_call_id: 'c1',
        name: 'read_file',
      },
      {
        id: 'm4',
        role: 'assistant',
        content: 'the plan is written',
        request_model: 'model-a',
      },
    ],
  };
  const page = workflowPage(
    one,
    { ...workflowPageState(one.id), view: 'agents', phase: 1, agent: 2 },
    { width: 120, height: 14, subagents: [writer], now: NOW },
  );
  assert.equal(page.state.agent, 2);
  const [band] = text(page.band);
  // the agent's place in the list, its state, calls, tokens and time, and the buttons that step through the list
  assert.match(
    band!,
    /^ ● write 1 \(5 of 5\) · done · 1 calls · ↑3\.0k · 8m 42s +phases {4}prev {4}next {4}show all {4}main {2}$/,
  );
  const rows = text(page.rows);
  // the record's first row names its agent and its model, in the record's own text column
  assert.equal(rows[0]!.slice(42), ' workflow · model-a');
  assert.match(rows[0]!, /^ {3}Write · 5 agents /);
  assert.match(
    rows.find((row) => row.startsWith(' > '))!,
    /^ > ● write 1 +8m 42s /,
  );
  const record = rows.map((row) => row.slice(42)).join('\n');
  assert.match(record, /Task · write the plan for case 1/);
  assert.match(record, /∴ Thought/);
  assert.match(record, /● Read\(task\.md\)/);
  assert.match(record, /Result · done · 1 calls/);
  assert.match(record, /the plan is written/);
  assert.deepEqual(page.wheels, [
    { from: 0, to: 40, moves: 'list' },
    { from: 42, to: 120, moves: 'record' },
  ]);
  // an agent that failed: its other send answers a click, and what ended it is under its record
  const failed = workflowPage(
    one,
    { ...workflowPageState(one.id), view: 'agents', phase: 1, agent: 3 },
    { width: 120, height: 14, now: NOW },
  );
  const lines = text(failed.rows).map((row) => row.slice(42));
  assert.equal(
    lines[1]!.trimEnd(),
    ' also sent as write 2 #2 (retry 1) · running',
  );
  assert.ok(lines.includes(' ✖ 429 slow down'));
  const send = failed.hits.find((hit) => hit.key === 'send:4')!;
  assert.deepEqual(
    [send.row, send.from, send.to, send.action],
    [1, 42, 120, { kind: 'agent', agent: 4 }],
  );
  assert.equal(failed.stoppable, false);
  // the one still running can be stopped, and says how its earlier attempt ended
  const running = workflowPage(
    one,
    { ...workflowPageState(one.id), view: 'agents', phase: 1, agent: 4 },
    { width: 120, height: 14, now: NOW },
  );
  assert.equal(running.stoppable, true);
  assert.match(
    stripAnsi(running.band[0]!),
    /next {4}show all {4}stop {4}main {2}$/,
  );
  assert.ok(
    text(running.rows).some(
      (row) => row.slice(42) === ' attempt 2 · earlier: stalled',
    ),
  );
});

test("a workflow's row in the strip reads its run: a bar, the agents done of those it will run, its phase and the rest", () => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const job = {
    id: 'j1',
    kind: 'agent',
    title: 'workflow compile',
    status: 'running',
    started: NOW - 900_000,
    detail: 'Write · 2 running · 1 waiting · 3 done · 1 failed',
    workflow: { run: 'w0000000a', name: 'compile' },
  } as unknown as Job;
  const [plain] = jobRows([job], { width: 120, now: NOW });
  assert.match(
    stripAnsi(plain!),
    /j1 workflow compile {2}Write · 2 running · 1 waiting · 3 done · 1 failed /,
  );
  const [row] = jobRows([job], {
    width: 120,
    now: NOW,
    runs: new Map([['j1', run()]]),
  });
  assert.match(
    stripAnsi(row!),
    /^ ● j1 workflow compile {2}███░{9} 3\/11 · Write · 2 running · 1 waiting · 1 failed /,
  );
  assert.equal(stringWidth(stripAnsi(row!)), 120);
  const sel = palette().sel_bg.slice(2, -1);
  assert.equal(row!.includes(sel), false);
  const [lit] = jobRows([job], {
    width: 120,
    now: NOW,
    runs: new Map([['j1', run()]]),
    hover: 'j1',
  });
  assert.ok(lit!.includes(sel));
});

test('a workflow row keeps its label and title until a click opens the live record', () => {
  for (const colours of [DEFAULT_DARK, DEFAULT_LIGHT] as const) {
    setPalette(buildPalette(...colours));
    const one = run();
    one.agents[4]!.session = 'session-held';
    const writer: SubagentView = {
      id: 'session-held',
      name: 'workflow',
      description: 'workflow: inspect a synthetic task description',
      summary: 'Input validation',
      activity: 'working',
      liveThinking: '**Private heading**\nDetail body.',
      messages: [],
      state: 'running',
      started: NOW - 1000,
      updated: NOW,
      tokens: 0,
    };
    const opts = {
      width: 160,
      height: 18,
      subagents: [writer],
      now: NOW,
      expanded: true,
    };
    const state = { ...workflowPageState(one.id), phase: 1 };
    const list = workflowPage(one, state, opts);
    const row = list.hits.find(
      (hit) => hit.action.kind === 'agent' && hit.action.agent === 4,
    )!;
    assert.match(text(list.rows)[row.row]!, /write 2 #2 .*Input validation/);
    assert.doesNotMatch(
      text(list.rows).join('\n'),
      /Private heading|Detail body|synthetic task/,
    );
    const selected = workflowPage(
      one,
      { ...state, view: 'agents', agent: 4 },
      opts,
    );
    assert.match(text(selected.rows).join('\n'), /Private heading/);
    assert.match(text(selected.rows).join('\n'), /Detail body/);
    assert.match(text(selected.rows).join('\n'), /synthetic task/);
  }
});

for (const [name, colours] of [
  ['dark', DEFAULT_DARK],
  ['light', DEFAULT_LIGHT],
] as const)
  test(
    name +
      ' workflow commands display their invocation and selected output without an agent conversation',
    () => {
      setPalette(buildPalette(...colours));
      const r = run();
      const first = agent(0, 'Work', 'step 5', 'running', {
        command: true,
        commandPreview: 'collect.ts --source … --batch 1',
        commandTimeout: 600,
        tokens: 0,
      });
      r.agents = [
        first,
        agent(1, 'Work', 'next', 'running', {
          command: true,
          commandPreview: 'lint --all',
        }),
      ];
      r.phases = [{ title: 'Work' }];
      let reads = 0;
      const opts = {
        width: 124,
        height: 10,
        now: NOW,
        commandActivity: (current: WorkflowRunView, index: number) => {
          assert.equal(current, r);
          assert.equal(index, 0);
          reads++;
          return {
            bytes: 321,
            pid: 197,
            output: 'processing rows\nlast complete line',
          };
        },
      };
      const state = workflowPageState(r.id);
      const phases = workflowPage(r, state, opts);
      assert.equal(reads, 0);
      assert.match(
        text(phases.rows).join('\n'),
        /collect\.ts --source … --batch 1/,
      );
      for (const width of [124, 72, 48]) {
        const detail = workflowPage(
          r,
          { ...state, view: 'agents', agent: 0, query: 'collect.ts' },
          { ...opts, width },
        );
        assert.deepEqual(detail.order, [0]);
        assert.ok(detail.stoppable);
        for (const row of [...detail.band, ...detail.rows])
          assert.equal(stringWidth(stripAnsi(row)), width, stripAnsi(row));
        assert.doesNotMatch(text(detail.band).join('\n'), /↑0/);
        if (width === 124) {
          const body = text(detail.rows).join('\n');
          assert.match(body, /\$ collect\.ts --source … --batch 1/);
          assert.match(body, /pid 197.*timeout.*321 bytes/);
          assert.match(body, /last complete line/);
        }
      }
      assert.equal(reads, 3);
      const old = { ...first };
      delete old.commandPreview;
      r.agents = [old];
      const legacy = workflowPage(
        r,
        { ...state, view: 'agents', agent: 0 },
        opts,
      );
      assert.equal(reads, 3);
      assert.match(text(legacy.rows).join('\n'), /running/);
    },
  );
