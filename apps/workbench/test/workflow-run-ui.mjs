import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import { settledLayout } from './helpers/settled-layout.mjs';
import { fileURLToPath } from 'node:url';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { tooltipClass } from 'circle-design/components/tooltip';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbMain = sel(WB_PARTS.main);
const wbOverview = sel(WB_PARTS.overview);
const wbNav = sel(WB_PARTS.nav);
const tooltipSel = sel(tooltipClass());
const overviewTwo = sel(OVERVIEW_PARTS.two);

// An agent of a workflow's run, opened beside the run in the background jobs mode, in both
// languages: the drawer widens and the row stays under the pointer, the heading says whose
// the agent is, one agent is stopped, a drawer without room for both leads back to the list,
// the overview opens an agent and gives the drawer its width back, and the subagents mode
// has a run's agents only while the run has no job. The conversation's state is changed
// through its runtime, as the live app's snapshots do.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
});
await server.listen();
// Pictures are taken for the design library's check of what they show, not kept.
const pictures = await mkdtemp(join(tmpdir(), 'circle-workflow-run-'));
const WORDS = {
  en: {
    retried: 'write 1 (retry 1)',
    retriedTwice: 'write 1 (retry 2)',
    startedAgain: 'did not finish; started again',
    working: 'working',
    running: 'running',
    finished: 'finished',
    failed: '1 failed',
    stopped: '1 stopped',
    twoStopped: '2 stopped',
    needsApproval: 'needs approval',
    showRun: 'show this run',
    stop: 'stop subagent',
    fullView: 'full view',
    close: 'close subagent',
    yes: 'yes',
    no: 'no',
    warning:
      'Note: stopping this subagent may make the workflow fail. Continue?',
    resize: 'resize drawer',
    oneSubagent: 'subagents panel, running a subagent',
    stopJob: 'stop background job',
  },
  'zh-CN': {
    retried: 'write 1（重试 1）',
    retriedTwice: 'write 1（重试 2）',
    startedAgain: '没有完成，已重新开始',
    working: '工作中',
    running: '运行中',
    finished: '已完成',
    failed: '1 个失败',
    stopped: '1 个已停止',
    twoStopped: '2 个已停止',
    needsApproval: '等待批准中',
    showRun: '查看这次运行',
    stop: '停止子代理',
    fullView: '完整视图',
    close: '关闭子代理',
    yes: '是',
    no: '否',
    warning: '注意：终止当前子代理可能会导致 workflow 出错，是否继续？',
    resize: '调整抽屉宽度',
    oneSubagent: '子代理 面板，正在运行 1 个子代理',
    stopJob: '停止后台任务',
  },
};

/** The text sizes of the settings page (src/theme.ts). */
const TEXT_SIZES = ['small', 'default', 'large', 'larger'];
const RUN_JOB = 'session1:wf';
/** An agent as its run lists it. */
const listed = (index, phase, label, state, extra = {}) => ({
  index,
  phase,
  label,
  state,
  attempt: 1,
  tokens: 12000 * (index + 1),
  elapsed: '1m 5s',
  ...extra,
});
/**
 * A run as the desktop projects it: its phases count their agents by state, and where a phase
 * has a label more than once each says which send it is.
 */
const workflowRun = (started, extra = {}) => {
  const agents = started.map((agent) => {
    const same = started.filter(
      ({ phase, label }) => phase === agent.phase && label === agent.label,
    );
    return same.length > 1
      ? { ...agent, place: same.indexOf(agent) + 1 }
      : agent;
  });
  const count = (of, state) =>
    of.filter((agent) => agent.state === state).length;
  return {
    id: 'w0000000a',
    sessionId: 'session1',
    jobId: RUN_JOB,
    name: 'compile',
    status: 'running',
    phase: 'Write',
    done: count(agents, 'done'),
    total: agents.length,
    phases: [...new Set(agents.map(({ phase }) => phase))].map((title) => {
      const of = agents.filter(({ phase }) => phase === title);
      return {
        title,
        total: of.length,
        running: count(of, 'running'),
        waiting: count(of, 'queued'),
        done: count(of, 'done'),
        failed: count(of, 'failed'),
        stopped: count(of, 'stopped'),
      };
    }),
    agents,
    ...extra,
  };
};
const job = (id, extra) => ({
  id,
  sessionId: 'session1',
  output: '',
  outputPath: '',
  stopRequested: false,
  ...extra,
});
const runJob = (run, extra = {}) =>
  job(RUN_JOB, {
    kind: 'agent',
    title: 'workflow compile',
    state: 'running',
    elapsed: '4m 10s',
    workflow: run.id,
    ...extra,
  });
/** Commands that have ended, the latest last. */
const COMMANDS = Array.from({ length: 40 }, (_, at) =>
  job(`session1:c${at}`, {
    kind: 'command',
    title: `command ${at}`,
    command: `echo ${at}`,
    state: 'completed',
    elapsed: '1s',
    endedAt: 100 + at,
  }),
);
/** A subagent with its own conversation, which is longer than the drawer is high. */
const subagent = (id, status, task, extra = {}) => ({
  id,
  sessionId: 'session1',
  name: task,
  description: task,
  status,
  model: 'sample-code-model',
  tokens: 0,
  messages: [
    {
      id: `${id}-task`,
      parentId: null,
      role: 'user',
      text: `the task of ${id}`,
      at: '10:24',
    },
    {
      id: `${id}-answer`,
      parentId: `${id}-task`,
      role: 'assistant',
      text: [
        `the answer of ${id}`,
        ...Array.from({ length: 30 }, (_, at) => `Paragraph ${at}.`),
      ].join('\n\n'),
      at: '10:25',
    },
  ],
  ...extra,
});
/** An agent's conversation, which keeps the run, the phase and the name it was started with. */
const agentOf = (run, agent, id = agent.agentId, attempt = agent.attempt) => {
  const working = agent.state === 'running' && attempt === agent.attempt;
  return subagent(
    id,
    working ? 'running' : 'completed',
    'workflow: write the file',
    {
      workflow: {
        run: run.id,
        name: run.name,
        phase: agent.phase,
        label: agent.label,
        index: agent.index,
        ...(agent.place ? { place: agent.place } : {}),
        attempt,
      },
    },
  );
};
const PLACE = 'compile › Write';
/**
 * A run at work beside two subagents the conversation sent out itself. One phase is done.
 * The other has an agent that started over after a stall, a label that was sent twice, an
 * agent that waits for its turn and one that was stopped.
 */
const atWork = (name = 'compile', label = 'write 2', phase = 'Write') => {
  const run = workflowRun(
    [
      listed(0, 'Find', 'find 1', 'done', { endedAt: 100, agentId: 'find-1' }),
      listed(1, 'Find', 'find 2', 'done', { endedAt: 200, agentId: 'find-2' }),
      listed(2, phase, 'write 1', 'running', {
        attempt: 2,
        agentId: 'second-try',
      }),
      listed(3, phase, label, 'failed', {
        endedAt: 400,
        error: '429 slow down',
        agentId: 'first-send',
      }),
      listed(4, phase, label, 'running', { agentId: 'second-send' }),
      listed(5, phase, 'write 3', 'queued', {
        elapsed: undefined,
        tokens: 0,
      }),
      listed(6, phase, 'write 4', 'stopped', {
        endedAt: 500,
        agentId: 'halted',
      }),
    ],
    { name },
  );
  return {
    jobs: [runJob(run)],
    workflows: [run],
    // The one heard from last comes first, as the desktop has them
    agents: [
      subagent('reader', 'completed', 'explore: read the changelog'),
      ...run.agents
        .filter(({ agentId }) => agentId)
        .map((agent) => agentOf(run, agent))
        .reverse(),
      agentOf(run, run.agents[2], 'first-try', 1),
      subagent('explorer', 'running', 'explore: find every reconnect call'),
    ],
    interactions: [],
  };
};

/** A run whose list is much longer than the drawer is high; its first agent is at work. */
const longRun = () => {
  const run = workflowRun(
    Array.from({ length: 60 }, (_, at) =>
      listed(at, 'Write', `case ${at}`, at ? 'done' : 'running', {
        agentId: `case-${at}`,
        ...(at ? { endedAt: 1000 - at, result: 'written' } : {}),
      }),
    ),
  );
  return {
    jobs: [runJob(run)],
    workflows: [run],
    agents: run.agents.map((agent) => agentOf(run, agent)),
    interactions: [],
  };
};

// What moves when the drawer changes its width, and a row of either list
const LAID_OUT = [
  wbMain,
  wbOverview,
  '.work-drawer',
  '.jobs-side',
  '.agent-detail',
  '.jobs-list .agent-row',
  '.agent-list .agent-row',
];
let browser;
/** A page of its own with this state, and what the parts of the check do and read there. */
async function visit({ language, theme, width = 1600 }, state) {
  const words = WORDS[language];
  const page = await browser.newPage({ viewport: { width, height: 950 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(
    `${server.resolvedUrls.local[0]}test/response-readability-ui.html?language=${language}&theme=${theme}#/session/session1`,
  );
  const overview = page.locator(wbOverview);
  await overview.locator('.overview-card').first().waitFor();
  const jobs = page.locator('[data-drawer-mode="jobs"]');
  const subagents = page.locator('[data-drawer-mode="subagents"]');
  const list = jobs.locator('.jobs-list');
  const row = (agent) => list.locator(`.agent-row[data-agent="${agent}"]`);
  const button = (mode) => page.locator(`button[data-mode="${mode}"]`);
  const publish = (state) =>
    page.evaluate(
      (state) =>
        window.readabilityFixture.runtime.change((draft) =>
          Object.assign(draft, state),
        ),
      state,
    );
  await publish(state);
  const settle = () => settledLayout(page, LAID_OUT);
  const drawerWidth = () =>
    page
      .locator('.work-drawer')
      .evaluate((node) => node.getBoundingClientRect().width);
  /** Waits until the drawer has this width, less its line, and what is in it has come to rest. */
  const drawerIs = async (width, when) => {
    await page
      .waitForFunction((width) => {
        const drawer = document.querySelector('.work-drawer');
        return Math.abs(drawer.getBoundingClientRect().width - width) <= 2;
      }, width)
      .catch(() => {});
    await settle();
    const now = await drawerWidth();
    assert.ok(
      Math.abs(now - width) <= 2,
      `${when}: the drawer is ${now}px wide, not ${width}px (${language})`,
    );
  };
  /** Waits until a button has the keyboard, by the start of its name or of its words. */
  const heldBy = async (name, when) => {
    const held = () => {
      const node = document.activeElement;
      if (node === document.body) return 'nothing';
      const words = node.getAttribute('aria-label') ?? node.textContent;
      return words.replace(/\s+/g, ' ').trim();
    };
    const end = Date.now() + 8000;
    let now = await page.evaluate(held);
    while (!now.startsWith(name) && Date.now() < end) {
      await page.waitForTimeout(50);
      now = await page.evaluate(held);
    }
    assert.ok(now.startsWith(name), `${when}: ${now} (${language})`);
  };
  /** Waits until an agent's row has the keyboard, which it gets after the layout has changed. */
  const keyboardOn = async (agent, when) => {
    const held = () => document.activeElement?.dataset.agent;
    await page
      .waitForFunction(
        (agent) => document.activeElement?.dataset.agent === agent,
        agent,
      )
      .catch(() => {});
    assert.equal(await page.evaluate(held), agent, `${when} (${language})`);
  };
  return {
    page,
    words,
    overview,
    jobs,
    subagents,
    detail: jobs.locator('.agent-detail'),
    side: jobs.locator('.jobs-side'),
    list,
    row,
    button,
    publish,
    settle,
    drawerWidth,
    drawerIs,
    heldBy,
    keyboardOn,
    /** Opens the background jobs mode from its button, and the run's card in it. */
    async showRun() {
      await button('jobs').click();
      await list.locator(`[data-job="${RUN_JOB}"] .jobs-card-toggle`).click();
      await list.locator('.agent-row').first().waitFor();
      await settle();
    },
    /** Opens an agent from its row and waits for its heading. */
    async open(agent, name) {
      await row(agent).click();
      await jobs
        .locator('.agent-title')
        .getByText(name, { exact: true })
        .waitFor();
      await settle();
    },
    /** The rows of the run: each one's name, the words under it and its dot. */
    rows: () =>
      list
        .locator('.agent-row')
        .evaluateAll((rows) =>
          rows.map((row) => [
            row.querySelector('.agent-row-name').textContent,
            row.querySelector('small').textContent,
            row.querySelector('i').dataset.state,
          ]),
        ),
    /** The run's phases, each with whether it is unfolded. */
    phases: () =>
      list
        .locator(`[data-job="${RUN_JOB}"] .jobs-group-toggle`)
        .evaluateAll((nodes) =>
          nodes.map((node) => [
            node.textContent.replace(/\s+/g, ' ').trim(),
            node.getAttribute('aria-expanded'),
          ]),
        ),
    /** The agents whose rows are marked as the open one. */
    current: () =>
      list
        .locator('.agent-row[aria-current]')
        .evaluateAll((rows) => rows.map((row) => row.dataset.agent)),
    /** The open agent's heading as it shows: its name, the line under it, its buttons. */
    heading: (mode = jobs) =>
      mode.locator('.agent-detail > header').evaluate((header) => ({
        name: header.querySelector('.agent-title > span').textContent,
        under: header.querySelector('.agent-title > small').innerText,
        buttons: [...header.querySelectorAll('button')]
          .filter((node) => node.checkVisibility())
          .map((node) => node.getAttribute('aria-label') ?? node.textContent),
      })),
    /** The run and phase under the name, where they are the way back to the list. */
    link: jobs.locator('.agent-title').getByRole('button'),
    /** Whether a row or a card's heading is whole inside its list's box. */
    inView: (locator) =>
      locator.evaluate((node) => {
        const list = node.closest('.jobs-list, .agent-list');
        const box = list.getBoundingClientRect();
        const own = node.getBoundingClientRect();
        return own.top >= box.top && own.bottom <= box.bottom;
      }),
    scrolled: () => list.evaluate((node) => node.scrollTop),
    /** Scrolls the list to its end, or to its top. */
    scrollTo: (end) =>
      list.evaluate((node, end) => {
        node.scrollTop = end === 'end' ? node.scrollHeight : 0;
      }, end),
    /** Picks a row that the lower edge of its list cuts, and answers how far the list was scrolled. */
    async pickCut(row) {
      const before = await row.evaluate((node) => {
        const list = node.closest('.jobs-list, .agent-list');
        const { top, height } = node.getBoundingClientRect();
        list.scrollTop +=
          top + height / 2 - list.getBoundingClientRect().bottom;
        return list.scrollTop;
      });
      await row.click({ position: { x: 20, y: 2 } });
      return before;
    },
    /** Opens a file of the workspace in the files mode. */
    async openFile() {
      await button('files').click();
      await page
        .locator('.virtual-file-tree')
        .getByText('README.md', { exact: true })
        .click();
      await page.locator('.file-view-heading').waitFor();
      await settle();
    },
    dialog: page.getByRole('dialog', { name: words.stop, exact: true }),
    tip: page.locator(tooltipSel),
    /** A button over the open agent. */
    headingButton: (name) =>
      jobs.locator('.agent-detail > header').getByRole('button', {
        name,
        exact: true,
      }),
    /** Rests on a button until its tip shows, then presses it: it acts on the press then. */
    async pressWithTip(button, name) {
      await button.hover();
      await page.locator(tooltipSel).getByText(name).first().waitFor();
      await page.mouse.down();
      await page.mouse.up();
    },
    /** Drags the drawer's edge: to the right it gets narrower. */
    async drag(by) {
      const edge = page.getByRole('separator', {
        name: words.resize,
        exact: true,
      });
      const box = await edge.boundingBox();
      const x = box.x + box.width / 2;
      await page.mouse.move(x, 500);
      await page.mouse.down();
      await page.mouse.move(x + by, 500, { steps: 8 });
      await page.mouse.up();
      await settle();
    },
    async picture(name) {
      await page.mouse.move(0, 0);
      await page.screenshot({
        animations: 'disabled',
        path: join(pictures, `${name}-${language}-${theme}.png`),
      });
    },
    async leave() {
      assert.deepEqual(errors, []);
      await page.close();
    },
  };
}

/**
 * A row opens its agent beside the list, in the same mode, and the list stays where it is.
 * Another row swaps the conversation, and × gives the drawer and the keyboard back.
 */
async function besideItsRun(how) {
  const at = await visit(how, atWork());
  const { page, words, jobs, detail, list, row } = at;
  await at.showRun();
  await at.drawerIs(380, 'the list alone');
  assert.deepEqual(await at.phases(), [
    ['Find 2/2', 'false'],
    [`Write 0/5 · ${words.failed} · ${words.stopped}`, 'true'],
  ]);
  // Where the row is, in every frame until the drawer has widened
  await row('second-send').evaluate((node) => {
    const place = () => {
      const { top, right } = node.getBoundingClientRect();
      return `top ${top}, right ${right}`;
    };
    const seen = new Set([place()]);
    window.rowPlaces = seen;
    requestAnimationFrame(function look() {
      seen.add(place());
      if (window.rowPlaces === seen) requestAnimationFrame(look);
    });
  });
  await at.open('second-send', 'write 2 #2');
  await at.drawerIs(760, 'an agent beside its run');
  await at.keyboardOn('second-send', 'the keyboard stays on the row');
  const places = await page.evaluate(() => {
    const seen = [...window.rowPlaces];
    window.rowPlaces = undefined;
    return seen;
  });
  assert.equal(places.length, 1, `the row moved: ${places.join('; ')}`);
  assert.deepEqual(
    [
      await jobs.isVisible(),
      await at.subagents.count(),
      await at.button('jobs').getAttribute('aria-pressed'),
      await at.button('agents').getAttribute('aria-pressed'),
    ],
    [true, 0, 'true', 'false'],
    'the mode stays the background jobs mode',
  );
  const boxes = await page.evaluate(() =>
    ['.work-drawer', '.agent-detail', '.jobs-side'].map((selector) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return [box.left, box.right];
    }),
  );
  const [start, end] = boxes[0];
  assert.deepEqual(
    boxes.slice(1),
    [
      [start, end - 340],
      [end - 340, end],
    ],
    'the conversation, then the list in a column at the end of the drawer',
  );
  assert.deepEqual(await at.current(), ['second-send']);
  assert.deepEqual(await at.heading(), {
    name: 'write 2 #2',
    under: PLACE,
    buttons: [words.stop, words.fullView, words.close],
  });
  const answer = (agent) =>
    detail.getByText(`the answer of ${agent}`, { exact: true });
  await answer('second-send').waitFor();
  await at.picture('beside-its-run');

  // The other conversation starts at its own top
  const transcript = detail.locator('.agent-transcript');
  const scrolled = () => transcript.evaluate((node) => node.scrollTop);
  await transcript.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  assert.ok((await scrolled()) > 0, 'the conversation is longer than its box');
  await at.open('first-send', 'write 2 #1');
  await answer('first-send').waitFor();
  assert.equal(await answer('second-send').count(), 0);
  assert.equal(await scrolled(), 0);
  assert.deepEqual(await at.current(), ['first-send']);
  await at.drawerIs(760, 'another agent of the run');

  // A key on the row of the open agent goes on to the buttons over it, and Tab from there into its conversation
  await page.keyboard.press('Enter');
  await at.heldBy(words.fullView, 'the first button over the agent');
  await page.keyboard.press('Tab');
  await at.heldBy(words.close, 'the button after it');
  await page.keyboard.press('Tab');
  assert.ok(
    await transcript.evaluate(
      (node) =>
        node === document.activeElement ||
        node.contains(document.activeElement),
    ),
    'then the conversation',
  );

  // The phase stays unfolded around the open agent once nothing in it runs any more
  const [run] = atWork().workflows;
  await at.publish({
    workflows: [
      workflowRun(
        run.agents.map((agent) =>
          ['running', 'queued'].includes(agent.state)
            ? { ...agent, state: 'done', endedAt: 600 }
            : agent,
        ),
      ),
    ],
  });
  await list
    .locator('.jobs-group-toggle')
    .filter({ hasText: 'Write 3/5' })
    .waitFor();
  assert.equal((await at.phases())[1][1], 'true');
  assert.deepEqual(await at.current(), ['first-send']);

  await detail.getByRole('button', { name: words.close, exact: true }).click();
  await detail.waitFor({ state: 'detached' });
  await at.drawerIs(380, 'the agent closed');
  await at.keyboardOn('first-send', 'the keyboard goes back to the row');
  assert.deepEqual(await at.current(), []);
  await at.leave();
}

/**
 * The heading calls an agent what its row calls it, over its run and phase, and only one at
 * work in a run at work can be stopped. What an agent did before it started over is a row of
 * its own directly over it.
 */
async function headings(how) {
  const at = await visit(how, atWork());
  const { page, words, jobs, detail, list } = at;
  await at.showRun();
  assert.deepEqual((await at.rows()).slice(0, 2), [
    ['write 1', words.startedAgain, 'idle'],
    [words.retried, words.working, 'run'],
  ]);
  assert.ok(
    await list
      .locator('.agent-row')
      .filter({ hasText: 'write 3' })
      .isDisabled(),
    'one that waits for its turn has no conversation to open',
  );
  await list.locator('.jobs-group-toggle').filter({ hasText: 'Find' }).click();
  for (const [agent, name, under, stoppable] of [
    ['second-try', words.retried, PLACE, true],
    ['first-try', 'write 1', PLACE, false],
    ['first-send', 'write 2 #1', PLACE, false],
    ['halted', 'write 4', PLACE, false],
    ['find-1', 'find 1', 'compile › Find', false],
    ['second-send', 'write 2 #2', PLACE, true],
  ]) {
    await at.open(agent, name);
    await detail.getByText(`the answer of ${agent}`, { exact: true }).waitFor();
    assert.deepEqual(await at.heading(), {
      name,
      under,
      buttons: [
        ...(stoppable ? [words.stop] : []),
        words.fullView,
        words.close,
      ],
    });
    assert.deepEqual(await at.current(), [agent]);
  }
  // A window too narrow for the drawer beside the conversation has no full view either
  await page.setViewportSize({ width: 900, height: 950 });
  await jobs.waitFor({ state: 'hidden' });
  await at.button('jobs').click();
  await detail.waitFor();
  assert.deepEqual((await at.heading()).buttons, [words.stop, words.close]);
  // The run has ended, and the agent is still on its way out
  const [run] = atWork().workflows;
  await at.publish({ workflows: [{ ...run, status: 'stopped' }] });
  await detail
    .getByRole('button', { name: words.stop, exact: true })
    .waitFor({ state: 'detached' });
  assert.deepEqual((await at.heading()).buttons, [words.close]);
  await at.leave();
}

/** An agent that started over more than once has a row for each attempt, the first one first. */
async function startedOver(how) {
  const run = workflowRun([
    listed(0, 'Write', 'write 1', 'running', { attempt: 3, agentId: 'third' }),
  ]);
  const [agent] = run.agents;
  const at = await visit(how, {
    jobs: [runJob(run)],
    workflows: [run],
    // The one heard from last comes first, as the desktop has them
    agents: [
      agentOf(run, agent),
      agentOf(run, agent, 'second', 2),
      agentOf(run, agent, 'first', 1),
      // A clone of the conversation has its own copy of each, with the same run
      ...[3, 2, 1].map((attempt) => ({
        ...agentOf(run, agent, `copy-${attempt}`, attempt),
        sessionId: 'session2',
      })),
    ],
    interactions: [],
  });
  await at.showRun();
  assert.deepEqual(
    (await at.rows()).map(([name]) => name),
    ['write 1', at.words.retried, at.words.retriedTwice],
  );
  await at.leave();
}

/**
 * Closing an agent gives the keyboard back to its row, brought into view where the list was
 * scrolled meanwhile, or else to the heading that the row is folded under.
 */
async function closing(how) {
  const at = await visit(how, longRun());
  const { words, detail, list, row } = at;
  const close = async () => {
    await detail
      .getByRole('button', { name: words.close, exact: true })
      .click();
    await detail.waitFor({ state: 'detached' });
    await at.settle();
  };
  await at.showRun();
  await at.open('case-36', 'case 36');
  await at.scrollTo('top');
  assert.equal(await at.inView(row('case-36')), false);
  await close();
  await at.keyboardOn('case-36', 'the keyboard goes back to the row');
  assert.ok(await at.inView(row('case-36')), 'the row is in view again');

  const phase = list.locator('.jobs-group-toggle').filter({ hasText: 'Write' });
  await at.open('case-36', 'case 36');
  await phase.click();
  await close();
  await at.heldBy('Write 59/60', 'the phase has the keyboard');
  assert.ok(await at.inView(phase));

  await phase.click();
  await at.open('case-36', 'case 36');
  const card = list.locator('.jobs-card-toggle');
  await card.click();
  await close();
  await at.heldBy('workflow compile', 'the run has the keyboard');

  // Under the finished jobs, folded, there is only their heading
  await card.click();
  const state = longRun();
  await at.publish({
    jobs: [{ ...state.jobs[0], state: 'completed', endedAt: 1 }],
    workflows: [{ ...state.workflows[0], status: 'done' }],
  });
  const finished = list.locator('h3 > .jobs-group-toggle').first();
  await finished.getByText(words.finished).waitFor();
  await at.open('case-36', 'case 36');
  await finished.click();
  await close();
  await at.heldBy(`${words.finished} 1`, 'the finished jobs have the keyboard');
  await finished.click();
  await at.publish(state);

  // A row pressed twice was picked for that time only: opened from the overview later, it comes into view
  await row('case-0').dblclick();
  await detail.waitFor();
  await close();
  await at.scrollTo('end');
  await at.overview
    .locator('.overview-agent')
    .filter({ hasText: 'case 0' })
    .click();
  await at.drawerIs(760, 'an agent opened from the overview');
  await at.keyboardOn('case-0', 'the keyboard goes to the row');
  assert.ok(await at.inView(row('case-0')), 'the row is in view');
  await at.leave();
}

/**
 * No row moves when an agent opens, whatever the text size and however long the phase's name
 * is: the bars stay as tall as every mode's, and a phase's heading stays on its line, the name
 * cut and the counts whole.
 */
async function stillRows(how) {
  const phase = 'Adversarial review of every finding, once more';
  const at = await visit(how, atWork('compile', 'write 2', phase));
  const { page, words, list } = at;
  await at.showRun();
  const heading = list.locator('.jobs-group-toggle').nth(1);
  const measure = () =>
    page.evaluate(() => {
      const box = (node) => node.getBoundingClientRect();
      const row = document.querySelector('[data-agent="second-send"]');
      const heading = document.querySelectorAll(
        '.jobs-list .jobs-group-toggle',
      )[1];
      const [name, counts] = heading.querySelectorAll('span');
      return {
        row: [box(row).top, box(row).right],
        bars: [
          ...document.querySelectorAll(
            '.agent-detail > header, .jobs-side > header',
          ),
        ].map((bar) => box(bar).height),
        nameCut: name.scrollWidth > name.clientWidth,
        countsWhole: counts.scrollWidth <= counts.clientWidth,
        inside: box(heading).right <= box(heading.closest('article')).right,
      };
    });
  for (const size of TEXT_SIZES) {
    await page.evaluate(
      (size) =>
        window.readabilityFixture.runtime.change((draft) => {
          draft.settings.textSize = size;
        }),
      size,
    );
    await at.settle();
    const before = await measure();
    assert.deepEqual(before.bars, [44], `the list alone, text size ${size}`);
    await at.open('second-send', 'write 2 #2');
    await at.drawerIs(760, `text size ${size}`);
    const after = await measure();
    assert.deepEqual(after.row, before.row, `the row stays, text size ${size}`);
    assert.deepEqual(after.bars, [44, 44], `both bars, text size ${size}`);
    assert.ok(after.nameCut && after.countsWhole && after.inside, size);
    await at.headingButton(words.close).click();
    await at.drawerIs(380, 'the agent closed');
  }
  assert.equal(
    await heading.locator('span').first().getAttribute('title'),
    phase,
  );
  assert.equal(
    (await at.phases())[1][0],
    `${phase} 0/5 · ${words.failed} · ${words.stopped}`,
  );
  // Counts that are wider than the narrowest drawer end inside it, and nothing scrolls sideways
  const [run] = atWork('compile', 'write 2', phase).workflows;
  await at.publish({
    workflows: [
      {
        ...run,
        phases: run.phases.map((one) => ({
          ...one,
          total: 1400,
          done: 1120,
          failed: 120,
          stopped: 100,
        })),
      },
    ],
  });
  await at.drag(200);
  await at.settle();
  assert.deepEqual(
    await list.evaluate((node) => [
      node.scrollWidth <= node.clientWidth,
      ...[...node.querySelectorAll('.jobs-group-toggle')]
        .slice(1)
        .map(
          (heading) =>
            heading.getBoundingClientRect().right <=
            heading.closest('article').getBoundingClientRect().right,
        ),
    ]),
    [true, true],
  );
  await at.leave();
}

/** Names the heading has no room for end in an ellipsis, and nothing runs past its edge. */
async function longNames(how) {
  const run = `${'compile-'.repeat(12)}run`;
  // Long parts without a place to break
  const label = `src/routes/${'organizationMembership'.repeat(5)}/service.ts`;
  const at = await visit(how, atWork(run, label));
  const { words, detail, link } = at;
  await at.showRun();
  await at.open('second-send', `${label} #2`);
  const fit = () =>
    detail.locator('> header').evaluate((header) => {
      const box = (node) => node.getBoundingClientRect();
      const title = header.querySelector('.agent-title');
      const buttons = [
        ...header.querySelectorAll('.agent-title ~ span button'),
      ];
      return {
        cut: [title, ...title.querySelectorAll('span, small, button')]
          .filter((node) => node.checkVisibility())
          .filter(
            (node) => node.clientWidth && node.scrollWidth > node.clientWidth,
          )
          .map((node) => getComputedStyle(node).textOverflow),
        inside:
          box(title).right <= box(buttons[0]).left &&
          box(buttons.at(-1)).right <= box(header).right,
      };
    });
  const both = { cut: ['ellipsis', 'ellipsis'], inside: true };
  assert.deepEqual(await fit(), both);
  assert.equal(await link.count(), 0);
  // What is cut is whole in the tooltip: which send it is comes last
  const tooltip = (locator) => locator.getAttribute('title');
  assert.deepEqual(
    [
      await tooltip(detail.locator('.agent-title > span')),
      await tooltip(detail.locator('.agent-title > small > span')),
      await tooltip(at.row('second-send').locator('.agent-row-name')),
    ],
    [`${label} #2`, `${run} › Write`, `${label} #2`],
  );
  await at.picture('long-names');
  // A confirmation wraps a name that has no place to break: the one for the whole run says which it is
  const [job] = atWork().jobs;
  await at.publish({
    jobs: [{ ...job, title: `workflow ${'compileEverything'.repeat(6)}` }],
  });
  await at.list
    .getByRole('button', { name: words.stopJob, exact: true })
    .click();
  const whole = at.page.getByRole('dialog', {
    name: words.stopJob,
    exact: true,
  });
  await whole.waitFor();
  assert.ok(
    await whole.evaluate((dialog) => {
      const text = document.createRange();
      text.selectNodeContents(dialog.querySelector('strong'));
      return (
        text.getBoundingClientRect().right <
        dialog.getBoundingClientRect().right - 16
      );
    }),
    'the name ends inside the dialog',
  );
  await at.picture('long-names-dialog');
  await at.page.keyboard.press('Escape');
  await whole.waitFor({ state: 'detached' });
  await at.drag(200);
  assert.deepEqual(await fit(), both);
  assert.equal(
    await link.getAttribute('title'),
    `${run} › Write · ${words.showRun}`,
    'the way back has the names whole in its tooltip',
  );
  await at.picture('long-names-narrow');
  await at.leave();
}

/** One agent is stopped once the person has confirmed it, and the run goes on. */
async function stopOne(how) {
  const at = await visit(how, atWork());
  const { page, words, detail } = at;
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  const dialog = page.getByRole('dialog', { name: words.stop, exact: true });
  const ask = async () => {
    await detail.getByRole('button', { name: words.stop, exact: true }).click();
    await dialog.waitFor();
  };
  const answer = async (name) => {
    await dialog.getByRole('button', { name, exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  const sent = () =>
    page.evaluate(() => {
      const { requests, jobs } =
        window.readabilityFixture.runtime.getSnapshot();
      return {
        requests: requests.map(({ kind, payload }) => ({ kind, payload })),
        stopRequested: jobs[0].stopRequested,
      };
    });
  await ask();
  assert.deepEqual(await dialog.locator('p').allTextContents(), [
    words.warning,
  ]);
  // The warning describes the dialog, and the answer that changes nothing comes first and has the keyboard
  assert.equal(
    await dialog.evaluate(
      (node) =>
        document.getElementById(node.getAttribute('aria-describedby'))
          .textContent,
    ),
    words.warning,
  );
  assert.deepEqual(await dialog.getByRole('button').allTextContents(), [
    words.no,
    words.yes,
  ]);
  await at.heldBy(words.no, 'the answer that changes nothing');
  await answer(words.no);
  assert.deepEqual(await sent(), { requests: [], stopRequested: false });
  await at.heldBy(words.stop, 'the keyboard is back on the button');
  await ask();
  await answer(words.yes);
  assert.deepEqual(await sent(), {
    requests: [{ kind: 'stop-job', payload: { id: RUN_JOB, agent: 4 } }],
    stopRequested: false,
  });
  await at.heldBy(words.stop, 'the keyboard is back on the button');
  // Stopped, it stays open, cannot be stopped again and is counted apart from the failed
  const state = atWork();
  const agents = state.workflows[0].agents.map((agent) =>
    agent.index === 4 ? { ...agent, state: 'stopped', endedAt: 600 } : agent,
  );
  await at.publish({ workflows: [workflowRun(agents)] });
  await detail
    .getByRole('button', { name: words.stop, exact: true })
    .waitFor({ state: 'detached' });
  assert.deepEqual(await at.heading(), {
    name: 'write 2 #2',
    under: PLACE,
    buttons: [words.fullView, words.close],
  });
  await at.heldBy(words.close, 'the next button has the keyboard');
  assert.deepEqual((await at.phases())[1], [
    `Write 0/5 · ${words.failed} · ${words.twoStopped}`,
    'true',
  ]);
  await at.leave();
}

/** An agent that ends while the person is asked about it leaves the keyboard on ×, whatever the answer. */
async function endsWhileAsked(how) {
  const at = await visit(how, atWork());
  const { page, words, detail, dialog } = at;
  await at.showRun();
  const ended = workflowRun(
    atWork().workflows[0].agents.map((agent) =>
      agent.index === 4 ? { ...agent, state: 'done', endedAt: 600 } : agent,
    ),
  );
  for (const answer of ['Escape', words.no, words.yes]) {
    await at.publish(atWork());
    await at.open('second-send', 'write 2 #2');
    await at.headingButton(words.stop).click();
    await dialog.waitFor();
    await at.publish({ workflows: [ended] });
    // Behind the dialog it is out of a role's reach
    await detail
      .locator(`button[aria-label="${words.stop}"]`)
      .waitFor({ state: 'detached' });
    if (answer === 'Escape') await page.keyboard.press(answer);
    else
      await dialog.getByRole('button', { name: answer, exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await at.heldBy(words.close, `answered with ${answer}`);
    await at.headingButton(words.close).click();
    await detail.waitFor({ state: 'detached' });
  }
  // It is offered only while the job itself runs: not while the whole run is being stopped, nor without the runtime
  const [job] = atWork().jobs;
  for (const state of ['stopping', 'interrupted']) {
    await at.publish(atWork());
    await at.open('second-send', 'write 2 #2');
    await at.headingButton(words.stop).waitFor();
    await at.publish({ jobs: [{ ...job, state }] });
    await at.headingButton(words.stop).waitFor({ state: 'detached' });
    await at.headingButton(words.close).click();
  }
  await at.leave();
}

/**
 * × and stop pressed once their tip shows act on the press. The keyboard ends where a quick
 * click leaves it, and no tip stays behind.
 */
async function pressedWithTheTip(how) {
  const at = await visit(how, longRun());
  const { page, words, detail, dialog, tip, row } = at;
  await at.showRun();
  // The last key was typed elsewhere: the mouse shows no focus ring after it
  await page.locator('.composer textarea').first().fill('');
  await page.keyboard.type('note');
  const ring = () =>
    page.evaluate(() => document.activeElement.matches(':focus-visible'));
  await at.open('case-0', 'case 0');
  await at.pressWithTip(at.headingButton(words.stop), words.stop);
  await dialog.waitFor();
  await dialog.getByRole('button', { name: words.no, exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await at.heldBy(words.stop, 'the keyboard is back on the button');
  assert.equal(await tip.count(), 0, 'no tip stays');
  assert.equal(await ring(), false, 'no ring on the button');

  await at.scrollTo('end');
  await at.pressWithTip(at.headingButton(words.close), words.close);
  await detail.waitFor({ state: 'detached' });
  await at.settle();
  await at.keyboardOn('case-0', 'the keyboard goes back to the row');
  assert.ok(await at.inView(row('case-0')), 'the row is in view');
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: 'detached' });
  await at.keyboardOn('case-0', 'the keyboard stays on the row');
  assert.equal(await ring(), false, 'no ring on the row');
  await at.leave();
}

/**
 * The keyboard moves only with what the person does in the drawer. While it is on the page, neither
 * a run that ends under the folded finished jobs nor one that goes takes it from there.
 */
async function leavesThePageAlone(how) {
  const state = atWork();
  const at = await visit(how, { ...state, jobs: [...state.jobs, ...COMMANDS] });
  const { page, words, detail, list, row } = at;
  const onThePage = () =>
    page.evaluate(
      () =>
        !document
          .querySelector('.work-drawer')
          .contains(document.activeElement),
    );
  const click = () =>
    page
      .locator('.transcript p:visible')
      .first()
      .click({ position: { x: 5, y: 5 } });
  await at.showRun();
  await list
    .locator('h3 > .jobs-group-toggle')
    .filter({ hasText: words.finished })
    .click();
  await row('second-send').click();
  await detail.waitFor();
  const [run] = state.workflows;
  await at.publish({
    jobs: [{ ...state.jobs[0], state: 'completed', endedAt: 1 }, ...COMMANDS],
    workflows: [
      workflowRun(
        run.agents.map((agent) => ({ ...agent, state: 'done', endedAt: 600 })),
        { status: 'done' },
      ),
    ],
  });
  await row('second-send').waitFor({ state: 'detached' });
  await at.drag(200);
  await at.link.waitFor();
  for (let time = 0; time < 3; time++) {
    await click();
    await at.publish({ interactions: [] });
    await at.settle();
    assert.ok(await onThePage(), `the keyboard is on the page, time ${time}`);
  }
  await at.publish({ jobs: COMMANDS, workflows: [] });
  await detail.waitFor({ state: 'detached' });
  await at.settle();
  assert.ok(await onThePage(), 'the run is gone');
  await at.leave();
}

/** Enter held on a row opens the agent and nothing more; pressed once more it goes on to the buttons. */
async function heldDown(how) {
  const at = await visit(how, atWork());
  const { page, words, dialog, row } = at;
  await at.showRun();
  await row('second-send').focus();
  for (let time = 0; time < 4; time++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await at.drawerIs(760, 'an agent open');
  await at.keyboardOn('second-send', 'the keyboard is on the row');
  assert.equal(await dialog.count(), 0);
  await page.keyboard.press('Enter');
  await at.heldBy(words.stop, 'the first button over the agent');
  await at.leave();
}

/**
 * The run ends while its agent is open: the card moves to the finished jobs, and the row keeps
 * the keyboard, so that Escape still closes the drawer. Once the run is gone its agent is closed
 * for good, also when a later run has the same number and lists the same conversation.
 */
async function runEnds(how) {
  const state = atWork();
  const at = await visit(how, state);
  const { page, detail, list, row } = at;
  await at.showRun();
  await row('second-send').focus();
  await page.keyboard.press('Enter');
  await at.drawerIs(760, 'an agent open');
  await at.keyboardOn('second-send', 'the keyboard is on the row');
  // Another application comes to the front: the row is told so and stays the active element
  await row('second-send').evaluate((node) => {
    node.dispatchEvent(new FocusEvent('blur'));
    node.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  const [run] = state.workflows;
  const done = workflowRun(
    run.agents.map((agent) => ({ ...agent, state: 'done', endedAt: 600 })),
    { status: 'done' },
  );
  await at.publish({
    jobs: [{ ...state.jobs[0], state: 'completed', endedAt: 1 }, ...COMMANDS],
    workflows: [done],
  });
  await list
    .locator(`[data-job="${RUN_JOB}"][data-state="completed"]`)
    .waitFor();
  await at.keyboardOn('second-send', 'the row keeps the keyboard');
  await page.keyboard.press('Escape');
  await page.locator('.work-drawer').waitFor({ state: 'hidden' });

  await at.button('jobs').click();
  await detail.waitFor();
  await at.publish({ jobs: [], workflows: [] });
  await detail.waitFor({ state: 'detached' });
  await at.drawerIs(380, 'the run is gone');
  await at.publish({ jobs: state.jobs, workflows: state.workflows });
  await list.locator('.jobs-card').waitFor();
  await at.settle();
  assert.equal(await detail.count(), 0, 'a later run does not open it again');
  await at.drawerIs(380, 'the list of a later run');
  await at.leave();
}

/** What an open agent waits for is said in full, and no longer once it is answered. */
async function waiting(how) {
  const at = await visit(how, atWork());
  const { words, detail } = at;
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  const asking = detail.locator('.agent-asking');
  assert.equal(await asking.count(), 0);
  await at.publish({
    interactions: [
      {
        id: 'edit',
        sessionId: 'session1',
        kind: 'approval',
        title: 'edit_file needs your permission',
        tool: 'edit_file',
        target: 'src/routes/files.ts',
        status: 'pending',
        revision: 1,
        origin: { agent: 'second-send', name: 'workflow' },
      },
    ],
  });
  await asking.waitFor();
  assert.equal(
    await asking.textContent(),
    `${words.needsApproval} · edit_file src/routes/files.ts`,
  );
  assert.deepEqual(
    (await at.rows()).find(([name]) => name === 'write 2 #2'),
    ['write 2 #2', words.needsApproval, 'wait'],
  );
  await at.publish({
    interactions: [
      {
        id: 'run',
        sessionId: 'session1',
        kind: 'approval',
        title: 'execute needs your permission',
        tool: 'execute',
        command: 'npm test',
        status: 'pending',
        revision: 1,
        origin: { agent: 'second-send', name: 'workflow' },
      },
    ],
  });
  await asking
    .getByText(`${words.needsApproval} · npm test`, { exact: true })
    .waitFor();
  await at.publish({ interactions: [] });
  await asking.waitFor({ state: 'detached' });
  await at.leave();
}

/**
 * An agent in the overview's in progress card opens beside its run too: its phase unfolds
 * and its row comes into view. The keyboard goes to the row once the overview, where it was,
 * has stepped aside; in a window with room for all three it stays where it was.
 */
async function fromTheOverview(how) {
  const state = atWork();
  // The run was stopped before forty commands ran, and its agents are still on their way out
  const run = workflowRun(
    state.workflows[0].agents.map((agent) =>
      ['running', 'queued'].includes(agent.state)
        ? { ...agent, state: 'stopped' }
        : agent,
    ),
    { status: 'stopped' },
  );
  const jobs = [runJob(run, { state: 'cancelled', endedAt: 1 }), ...COMMANDS];
  for (const width of [1600, 2000]) {
    const at = await visit(
      { ...how, width },
      { ...state, jobs, workflows: [run] },
    );
    const chosen = at.overview
      .locator('.overview-agent')
      .filter({ hasText: 'write 2 #2' });
    await chosen.click();
    await at.jobs
      .locator('.agent-title')
      .getByText('write 2 #2', { exact: true })
      .waitFor();
    await at.drawerIs(760, 'an agent opened from the overview');
    assert.deepEqual(
      (await at.phases()).map(([, unfolded]) => unfolded),
      ['false', 'true'],
      'its phase alone unfolds',
    );
    assert.deepEqual(await at.current(), ['second-send']);
    assert.ok(await at.inView(at.row('second-send')), 'its row is in view');
    assert.ok((await at.scrolled()) > 0, 'the run is under the other jobs');
    assert.equal(await at.overview.isVisible(), width === 2000);
    if (width === 1600)
      await at.keyboardOn('second-send', 'the keyboard goes to the row');
    else {
      assert.ok(
        await chosen.evaluate((node) => node === document.activeElement),
        'the keyboard stays in the overview',
      );
      // What the row cuts is whole in its tooltips, and what the agent was sent to do shows there
      assert.deepEqual(
        await chosen.evaluate(
          (node, twoSel) =>
            [node, ...node.querySelectorAll(`${twoSel} > *`)].map(
              ({ title }) => title,
            ),
          overviewTwo,
        ),
        [`${PLACE} · write the file`, 'write 2 #2', PLACE],
      );
      // Chosen again it is shown again, scrolled away as it was
      await at.scrollTo('top');
      assert.equal(await at.inView(at.row('second-send')), false);
      await chosen.click();
      await at.settle();
      assert.ok(await at.inView(at.row('second-send')), 'its row is back');
    }
    await at.leave();
  }
}

/**
 * In a narrow window the overview lies over the conversation. A finished job chosen there has
 * the keyboard on its card, not on the row of the agent that closes, although its card is still
 * to be drawn: the finished jobs were folded.
 */
async function jobInANarrowWindow(how) {
  const state = atWork();
  const at = await visit(how, { ...state, jobs: [...state.jobs, ...COMMANDS] });
  const { page, detail, list, words } = at;
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  await list
    .locator('h3 > .jobs-group-toggle')
    .filter({ hasText: words.finished })
    .click();
  await page.setViewportSize({ width: 1000, height: 950 });
  await at.jobs.waitFor({ state: 'hidden' });
  await at.button('jobs').click();
  await detail.waitFor();
  await at.button('overview').click();
  await at.overview
    .locator('[aria-labelledby="overview-jobs"] .overview-row')
    .filter({ hasText: 'command 39' })
    .click();
  await detail.waitFor({ state: 'detached' });
  await list.locator('[data-job="session1:c39"] .jobs-card-toggle').waitFor();
  await at.heldBy('command 39', 'the chosen job has the keyboard');
  assert.ok(
    await at.jobs.evaluate((node) => node.contains(document.activeElement)),
  );
  await at.leave();
}

/** A job chosen in the overview is what shows: the agent open beside a run closes. */
async function jobFromTheOverview(how) {
  const state = atWork();
  const at = await visit(
    { ...how, width: 2000 },
    { ...state, jobs: [...state.jobs, ...COMMANDS] },
  );
  await at.showRun();
  for (const [title, id] of [
    ['command 38', 'session1:c38'],
    ['workflow compile', RUN_JOB],
  ]) {
    await at.open('second-send', 'write 2 #2');
    await at.drawerIs(760, 'an agent beside the overview');
    await at.overview
      .locator('[aria-labelledby="overview-jobs"] .overview-row')
      .filter({ hasText: title })
      .click();
    await at.detail.waitFor({ state: 'detached' });
    await at.drawerIs(380, `${title} chosen in the overview`);
    assert.deepEqual(await at.current(), []);
    const card = at.list.locator(`[data-job="${id}"]`);
    assert.equal(
      await card.locator('.jobs-card-toggle').getAttribute('aria-expanded'),
      'true',
    );
    assert.ok(await at.inView(card.locator('.jobs-card-toggle')), title);
    await at.heldBy(title, 'the keyboard stays in the overview');
    assert.ok(
      await at.overview.evaluate((node) =>
        node.contains(document.activeElement),
      ),
    );
  }
  // A finished job chosen while the finished ones are folded unfolds them
  await at.list
    .locator('h3 > .jobs-group-toggle')
    .filter({ hasText: at.words.finished })
    .click();
  const last = at.list.locator('[data-job="session1:c39"] .jobs-card-toggle');
  assert.equal(await last.count(), 0);
  await at.overview
    .locator('[aria-labelledby="overview-jobs"] .overview-row')
    .filter({ hasText: 'command 39' })
    .click();
  await last.waitFor();
  assert.equal(await last.getAttribute('aria-expanded'), 'true');
  // The same job chosen once more shows once more, folded and scrolled away as it was
  const again = at.list.locator(`[data-job="${RUN_JOB}"] .jobs-card-toggle`);
  await again.click();
  await at.scrollTo('end');
  assert.equal(await at.inView(again), false);
  await at.overview
    .locator('[aria-labelledby="overview-jobs"] .overview-row')
    .filter({ hasText: 'workflow compile' })
    .click();
  await at.list.locator('.agent-row').first().waitFor();
  assert.ok(await at.inView(again), 'the job is in view again');
  await at.leave();
}

/**
 * A drawer narrower than 620 px has no room for both: the conversation has it, the list is
 * out of sight and out of reach, and the run and phase under the name lead back to the row.
 */
async function narrowDrawer(how) {
  const at = await visit(how, longRun());
  const { page, words, detail, side, link, row } = at;
  await at.showRun();
  // Far down the list, a row that its lower edge cuts stays under the pointer as well
  const scrolled = await at.pickCut(row('case-40'));
  await at.drawerIs(760, 'an agent far down the list');
  assert.deepEqual(await at.current(), ['case-40']);
  assert.equal(await at.scrolled(), scrolled, 'the list does not scroll');
  await at.open('case-36', 'case 36');
  await at.drag(200);
  await at.drawerIs(560, 'dragged narrow');
  assert.equal(await side.isVisible(), false, 'the list is out of sight');
  assert.equal(
    await detail.evaluate((node) => node.getBoundingClientRect().width),
    await at.drawerWidth(),
    'the conversation has the room',
  );
  assert.deepEqual(await at.heading(), {
    name: 'case 36',
    under: PLACE,
    buttons: [PLACE, words.fullView, words.close],
  });
  assert.equal(await link.getAttribute('title'), `${PLACE} · ${words.showRun}`);
  await at.picture('narrow-drawer');
  // The Tab key goes through the heading and the conversation and leaves the drawer
  await link.focus();
  const stops = [];
  do {
    await page.keyboard.press('Tab');
    stops.push(
      await page.evaluate(() => {
        const held = document.activeElement;
        return held.closest('.jobs-side')
          ? 'the list'
          : held.closest('.agent-detail')
            ? held.getAttribute('aria-label')
            : 'outside';
      }),
    );
  } while (stops.at(-1) !== 'outside' && stops.length < 20);
  assert.deepEqual(stops.slice(0, 2), [words.fullView, words.close]);
  assert.equal(stops.at(-1), 'outside', stops.join(', '));
  assert.ok(!stops.includes('the list'), stops.join(', '));

  await link.press('Enter');
  await detail.waitFor({ state: 'detached' });
  await at.drawerIs(380, 'back at the list');
  await at.keyboardOn('case-36', 'the keyboard goes to the row');
  assert.ok(await at.inView(row('case-36')), 'the row is in view');
  assert.equal(await at.scrolled(), scrolled, 'the list is where it was');

  // The mode keeps the width the person gave it. With the row out of sight the keyboard is on the way back to it
  await page.keyboard.press('Enter');
  await detail.waitFor();
  await at.drawerIs(560, 'an agent opened again');
  assert.equal(await side.isVisible(), false);
  await at.heldBy(PLACE, 'the way back has the keyboard');
  await page.keyboard.press('Enter');
  await detail.waitFor({ state: 'detached' });
  await at.keyboardOn('case-36', 'the keyboard goes to the row again');

  // Widened again, the drawer has room for both
  await at.open('case-36', 'case 36');
  await at.drag(-200);
  await at.drawerIs(760, 'widened again');
  assert.ok(await side.isVisible(), 'the list is there again');
  assert.equal(await at.scrolled(), scrolled, 'the list is where it was');
  assert.deepEqual(await at.heading(), {
    name: 'case 36',
    under: PLACE,
    buttons: [words.fullView, words.close],
  });

  // An agent opened from the overview in the narrow drawer leads back to its own row, wherever the list was
  await at.drag(200);
  await link.click();
  await at.drawerIs(380, 'the list alone');
  await at.list.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  assert.equal(await at.inView(row('case-0')), false);
  await at.overview
    .locator('.overview-agent')
    .filter({ hasText: 'case 0' })
    .click();
  await at.drawerIs(560, 'an agent opened from the overview');
  await link.click();
  await at.drawerIs(380, 'back at the list');
  await at.keyboardOn('case-0', 'the keyboard goes to the row');
  assert.ok(await at.inView(row('case-0')), 'the row is in view');
  await at.leave();
}

/**
 * In a window without room for the drawer beside the sidebar, the sidebar folds while an agent is
 * open. The keyboard is on the agent's row while the list is there and on the way back while it is
 * not, through every change of the drawer's width, and Escape closes the drawer.
 */
async function theSidebarFolds(how) {
  const at = await visit({ ...how, width: 1280 }, longRun());
  const { page, row } = at;
  const sidebar = () =>
    page
      .locator(wbNav)
      .first()
      .evaluate((node) => Math.round(node.getBoundingClientRect().width));
  await at.showRun();
  const before = await sidebar();
  assert.ok(before > 200, `the sidebar is ${before}px wide`);
  await row('case-0').focus();
  await page.keyboard.press('Enter');
  await at.drawerIs(760, 'an agent open');
  assert.equal(await sidebar(), 0, 'the sidebar folds');
  await at.keyboardOn('case-0', 'the list is there');
  await at.drag(200);
  await at.drawerIs(560, 'dragged narrow');
  await at.heldBy(PLACE, 'the list is out of sight');
  await at.drag(-200);
  await at.drawerIs(760, 'dragged wide');
  await at.keyboardOn('case-0', 'the list is back');
  await page.keyboard.press('Escape');
  await page.locator('.work-drawer').waitFor({ state: 'hidden' });
  await at.settle();
  assert.equal(await sidebar(), before, 'the sidebar is back');
  await at.leave();
}

/**
 * The person brings the overview in where there is no room for it, and the open mode gives
 * way. Put away again, the overview gives the mode its width back, unless the person has
 * dragged the drawer meanwhile.
 */
async function overviewInAndOut(how) {
  for (const mode of ['jobs', 'agents', 'files']) {
    const at = await visit(how, atWork());
    if (mode === 'jobs') {
      await at.showRun();
      await at.open('second-send', 'write 2 #2');
    } else if (mode === 'agents') {
      await at.button('agents').click();
      await at.subagents.locator('.agent-row').first().click();
    } else await at.openFile();
    const bringIn = async () => {
      await at.button('overview').click();
      await at.overview.waitFor();
      await at.settle();
      return at.drawerWidth();
    };
    const putAway = async () => {
      await at.button('overview').click();
      await at.overview.waitFor({ state: 'hidden' });
    };
    // The width the mode opens with, then one that the person gave it
    let narrowed;
    for (const width of [760, 700]) {
      if (width === 700) await at.drag(60);
      await at.drawerIs(width, `${mode}: an agent open`);
      assert.equal(await at.overview.isVisible(), false);
      narrowed = await bringIn();
      assert.ok(narrowed < 620, `${mode}: ${narrowed}px beside the overview`);
      if (mode === 'jobs')
        assert.deepEqual(
          [await at.side.isVisible(), await at.link.count()],
          [false, 1],
          'the overview leaves no room for the list',
        );
      await putAway();
      await at.drawerIs(width, `${mode}: the overview put away`);
      if (mode === 'jobs') assert.ok(await at.side.isVisible());
    }
    await bringIn();
    await at.drag(40);
    await at.drawerIs(narrowed - 40, `${mode}: dragged beside the overview`);
    await putAway();
    await at.drawerIs(narrowed - 40, `${mode}: the width the person gave it`);
    await at.leave();
  }
  // It steps aside by itself for a file, and the agent has its width and its list again
  const at = await visit(how, atWork());
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  await at.drawerIs(760, 'an agent open');
  await at.button('overview').click();
  await at.overview.waitFor();
  await at.settle();
  assert.ok((await at.drawerWidth()) < 620, 'the agent gave way');
  await at.openFile();
  await at.overview.waitFor({ state: 'hidden' });
  await at.button('jobs').click();
  await at.detail.waitFor();
  await at.drawerIs(760, 'back at the agent');
  assert.ok(await at.side.isVisible());
  // So it does when the window gets too narrow for the overview: the agent takes the sidebar's room there
  await at.button('overview').click();
  await at.overview.waitFor();
  await at.settle();
  assert.ok((await at.drawerWidth()) < 620, 'the agent gave way again');
  await at.page.setViewportSize({ width: 900, height: 950 });
  await at.jobs.waitFor({ state: 'hidden' });
  await at.button('jobs').click();
  await at.detail.waitFor();
  await at.drawerIs(900, 'the agent in a narrow window');
  await at.leave();
}

/** A file its conversation names opens from the agent's own workspace, and the mode leads back to where it was read. */
async function fileFromAnAgent(how) {
  const state = atWork();
  const at = await visit(how, state);
  const { page, detail } = at;
  await page.evaluate(() =>
    window.readabilityFixture.runtime.change((draft) => {
      const { workspaceId } = draft.sessions.find(
        ({ id }) => id === 'session1',
      );
      const agent = draft.agents.find(({ id }) => id === 'second-send');
      Object.assign(agent, {
        resourceSessionId: agent.id,
        readOnly: true,
        workspaceId,
        messages: Array.from({ length: 60 }, (_, at) => ({
          id: `source-${at}`,
          parentId: null,
          role: 'assistant',
          at: '10:24',
          text: `Finding ${at}: [README source](README.md#L2)`,
        })),
      });
    }),
  );
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  const link = detail
    .getByRole('link', { name: 'README source', exact: true })
    .nth(40);
  await link.scrollIntoViewIfNeeded();
  const transcript = detail.locator('.agent-transcript');
  const read = await transcript.evaluate((node) => node.scrollTop);
  assert.ok(read > 0);
  await link.click();
  await page
    .locator('.file-view-heading strong')
    .getByText('README.md', { exact: true })
    .waitFor();
  assert.match(
    await page.locator('.file-view [data-file-source="origin"]').textContent(),
    /workflow: write the file/,
  );
  await at.button('jobs').click();
  await detail.waitFor();
  assert.deepEqual(await at.current(), ['second-send']);
  assert.ok(
    Math.abs((await transcript.evaluate((node) => node.scrollTop)) - read) <= 2,
    'the conversation is where it was read',
  );
  await at.leave();
}

/**
 * The subagents mode has the subagents the conversation sent out itself. A run's agents are
 * there, by run and phase, once the run is not among the background jobs any more.
 */
async function subagentsMode(how) {
  const state = atWork();
  const at = await visit(how, state);
  const { page, words, subagents } = at;
  const groups = () =>
    subagents
      .locator('.agent-list section')
      .evaluateAll((groups) =>
        groups.map((group) => [
          group.querySelector('h3').textContent,
          ...[...group.querySelectorAll('.agent-row-name')].map(
            (name) => name.textContent,
          ),
        ]),
      );
  const button = at.button('agents');
  assert.deepEqual(
    [await button.getAttribute('aria-label'), await button.innerText()],
    [words.oneSubagent, '1'],
    'the count leaves out the agents of the run',
  );
  await button.click();
  await subagents.waitFor();
  const own = [
    [words.running, 'explore'],
    [words.finished, 'explore'],
  ];
  assert.deepEqual(await groups(), own);
  await subagents.locator('.agent-row').first().click();
  await at.drawerIs(760, 'a subagent of the conversation');
  assert.deepEqual(await at.heading(subagents), {
    name: 'explore',
    under: 'find every reconnect call',
    buttons: [words.fullView, words.close],
  });
  await at.picture('subagents');

  // Circle was started again: the conversation has the agents, and no job of the run
  await at.showRun();
  await at.open('second-send', 'write 2 #2');
  await at.publish({
    jobs: COMMANDS.slice(0, 2),
    workflows: [],
    agents: state.agents.map((agent) =>
      agent.workflow ? { ...agent, status: 'completed' } : agent,
    ),
  });
  await at.detail.waitFor({ state: 'detached' });
  await at.drawerIs(380, 'the run is gone');
  assert.equal(await at.list.locator('.jobs-card').count(), 2);
  await button.click();
  await subagents.waitFor();
  assert.deepEqual(await groups(), [
    ...own,
    [`${words.finished} · compile › Find`, 'find 1', 'find 2'],
    [
      `${words.finished} · ${PLACE}`,
      'write 1',
      words.retried,
      'write 2 #1',
      'write 2 #2',
      'write 4',
    ],
  ]);
  await subagents
    .locator('.agent-row')
    .filter({ hasText: 'write 2 #2' })
    .click();
  await subagents
    .locator('.agent-title')
    .getByText('write 2 #2', { exact: true })
    .waitFor();
  assert.deepEqual(await at.heading(subagents), {
    name: 'write 2 #2',
    under: PLACE,
    buttons: [words.fullView, words.close],
  });
  assert.deepEqual(
    await subagents.evaluate((node) =>
      [
        '.agent-row[aria-current] .agent-row-name',
        '.agent-title > span',
        '.agent-title > small',
      ].map((selector) => node.querySelector(selector).title),
    ),
    ['write 2 #2', 'write 2 #2', PLACE],
    'what is cut is whole in a tooltip',
  );

  // A subagent that runs in the background is stopped by its own job
  await at.publish({
    jobs: [
      job('session1:sub', {
        kind: 'agent',
        title: 'explore: find every reconnect call',
        state: 'running',
        elapsed: '9s',
        agentId: 'explorer',
      }),
    ],
    agents: state.agents.filter(({ id }) => id === 'explorer'),
  });
  await subagents.locator('.agent-row').click();
  await at.settle();
  assert.deepEqual((await at.heading(subagents)).buttons, [
    words.stop,
    words.fullView,
    words.close,
  ]);
  await subagents
    .getByRole('button', { name: words.stop, exact: true })
    .click();
  const whole = page.getByRole('dialog', { name: words.stopJob, exact: true });
  await whole.waitFor();
  await page.keyboard.press('Escape');
  await whole.waitFor({ state: 'detached' });
  await subagents
    .getByRole('button', { name: words.close, exact: true })
    .click();

  // A long list does not scroll under a picked row; one opened from the overview comes into view
  await at.publish({
    agents: Array.from({ length: 40 }, (_, at) =>
      subagent(`task-${at}`, 'running', `explore: plain task ${at}`),
    ),
  });
  const task = (at) =>
    subagents.locator('.agent-row').filter({ hasText: `plain task ${at}` });
  const opened = (at) =>
    subagents
      .locator('.agent-title')
      .getByText(`plain task ${at}`, { exact: true });
  await task(5).click();
  await opened(5).waitFor();
  await at.settle();
  const scrolled = await at.pickCut(task(30));
  const list = subagents.locator('.agent-list');
  await opened(30).waitFor();
  await at.settle();
  assert.equal(await list.evaluate((node) => node.scrollTop), scrolled);
  await subagents
    .getByRole('button', { name: words.close, exact: true })
    .click();
  await at.overview
    .locator('.overview-agent')
    .filter({ hasText: 'plain task 39' })
    .click();
  await opened(39).waitFor();
  await at.settle();
  assert.ok(await at.inView(task(39)));
  await at.leave();

  // Chosen again it comes into view again
  const wide = await visit(
    { ...how, width: 2000 },
    {
      jobs: [],
      workflows: [],
      interactions: [],
      agents: Array.from({ length: 40 }, (_, at) =>
        subagent(`task-${at}`, 'running', `explore: plain task ${at}`),
      ),
    },
  );
  const again = wide.overview
    .locator('.overview-agent')
    .filter({ hasText: 'plain task 39' });
  const itsRow = wide.subagents
    .locator('.agent-row')
    .filter({ hasText: 'plain task 39' });
  await again.click();
  await itsRow.waitFor();
  await wide.settle();
  assert.ok(await wide.inView(itsRow));
  await wide.subagents.locator('.agent-list').evaluate((node) => {
    node.scrollTop = 0;
  });
  assert.equal(await wide.inView(itsRow), false);
  await again.click();
  await wide.settle();
  assert.ok(await wide.inView(itsRow), 'its row is back');
  await wide.leave();
}

try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const how of [
    { language: 'en', theme: 'light' },
    { language: 'zh-CN', theme: 'dark' },
  ]) {
    for (const part of [
      besideItsRun,
      headings,
      startedOver,
      closing,
      stillRows,
      longNames,
      stopOne,
      endsWhileAsked,
      pressedWithTheTip,
      leavesThePageAlone,
      heldDown,
      runEnds,
      waiting,
      fromTheOverview,
      jobFromTheOverview,
      jobInANarrowWindow,
      narrowDrawer,
      theSidebarFolds,
      overviewInAndOut,
      fileFromAnAgent,
      subagentsMode,
    ]) {
      await part(how);
      // The gate ends a check that says nothing for long
      console.log(`workflow run (${how.language}): ${part.name}`);
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
