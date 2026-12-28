import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import { fileURLToPath } from 'node:url';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { REQUEST_PARTS } from 'circle-design/components/permission-request';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbOverview = sel(WB_PARTS.overview);
const overviewTwo = sel(OVERVIEW_PARTS.two);
const requestFrom = sel(REQUEST_PARTS.from);

// The overview's cards as the conversation's state makes them, in both languages. The
// conversation's state is changed through its runtime, as the live app's snapshots do.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
});
await server.listen();
// Pictures are taken for the design library's check of what they show, not kept.
const pictures = await mkdtemp(join(tmpdir(), 'circle-overview-cards-'));
const WORDS = {
  en: {
    plan: 'plan',
    oneSubagent: '1 subagent',
    planAndSubagent: 'plan 1/2 · 1 subagent',
    tokens: 'tokens',
    cost: 'cost',
    cache: 'cache',
    waitingApproval: 'needs approval',
    waiting: 'waiting for you',
    done: 'done',
    elapsed: '7m 27s',
    runElapsed: '4m 10s',
    failed: 'failed',
    stopped: 'stopped',
    twoMore: 'show 2 more',
    threeMore: 'show 3 more',
    less: 'show less',
    subagentsPanel: 'subagents panel',
    subagentsRunning: 'subagents panel, running a subagent',
    running: 'running',
    queued: 'waiting',
    oneFailed: '1 failed',
    retried: 'write 1 (retry 1)',
  },
  'zh-CN': {
    plan: '计划',
    oneSubagent: '1 个子代理',
    planAndSubagent: '计划 1/2 · 1 个子代理',
    tokens: 'token 数',
    cost: '费用',
    cache: '缓存',
    // The words of the design's overview board.
    waitingApproval: '等待批准中',
    waiting: '等待回应中',
    done: '完成',
    elapsed: '7 分 27 秒',
    runElapsed: '4 分 10 秒',
    failed: '失败',
    stopped: '已停止',
    twoMore: '再显示 2 个',
    threeMore: '再显示 3 个',
    less: '收起',
    subagentsPanel: '子代理 面板',
    subagentsRunning: '子代理 面板，正在运行 1 个子代理',
    running: '运行中',
    queued: '等待中',
    oneFailed: '1 个失败',
    retried: 'write 1（重试 1）',
  },
};
// How a row of the in progress card fits: anything past the row's or the card's right
// edge, whether the name, the description and the words at the end are cut short.
const rowFit = (row) => {
  const box = (node) => node.getBoundingClientRect();
  const textWidth = (node) => {
    const text = document.createRange();
    text.selectNodeContents(node);
    return box(text).width;
  };
  const name = row.querySelector('.overview-name');
  const detail = row.querySelector('.overview-detail');
  const end = row.querySelector('[data-end-text]');
  return {
    overflow:
      Math.max(
        ...[...row.querySelectorAll('*')].map((node) => box(node).right),
      ) - box(row).right,
    cardOverflow: box(row).right - box(row.closest('.overview-body')).right,
    // To a fraction of a pixel, as the browser decides on the ellipsis
    nameCut: textWidth(name) > box(name).width + 0.01,
    nameTooltip: name.title,
    detail: detail ? Math.round(box(detail).width) : null,
    endCut: end.scrollWidth > end.clientWidth,
    endWidth: Math.round(box(end).width),
    ellipsis: getComputedStyle(end).textOverflow,
    tooltip: end.title,
  };
};
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const [language, theme] of [
    ['en', 'light'],
    ['zh-CN', 'dark'],
  ]) {
    const words = WORDS[language];
    const page = await browser.newPage({
      viewport: { width: 1400, height: 950 },
    });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(
      `${server.resolvedUrls.local[0]}test/response-readability-ui.html?language=${language}&theme=${theme}#/session/session1`,
    );
    await page.locator(`${wbOverview} .overview-card`).first().waitFor();
    const settle = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    const progress = page.locator(
      'section.overview-card[aria-labelledby="overview-progress"]',
    );
    // The plan's steps, one row each, marked by their state
    const planRows = progress.locator('.overview-plan');
    const planSteps = () =>
      planRows.evaluateAll((rows) =>
        rows.map((row) => ({
          text: row.querySelector('.overview-name').textContent,
          mark: row.querySelector('.overview-plan-mark svg')
            ? 'check'
            : row.querySelector('.overview-plan-mark .overview-dot').dataset
                .state,
          current: row.getAttribute('aria-current'),
          end: row.querySelector('[data-end-text]')?.textContent ?? null,
        })),
      );

    // The background jobs card: a job that ends keeps its row and says how it ended.
    const jobsCard = page.locator(
      'section.overview-card[aria-labelledby="overview-jobs"]',
    );
    const setJobs = (jobs) =>
      page.evaluate((rows) => {
        window.readabilityFixture.runtime.change((state) => {
          state.jobs = rows.map((row) => ({
            sessionId: 'session1',
            kind: 'command',
            title: `Verify ${row.id}`,
            command: `npm run ${row.id}`,
            elapsed: '7m 27s',
            output: '',
            outputPath: '',
            stopRequested: false,
            ...row,
          }));
        });
      }, jobs);
    const jobEnds = () =>
      jobsCard.locator('.overview-row').evaluateAll((rows) =>
        rows.map((row) => ({
          name: row.querySelector('.overview-name').textContent,
          end: row.querySelector('[data-end-text]').textContent,
          tooltip: row.querySelector('[data-end-text]').title,
          dot: row.querySelector('.overview-dot').dataset.state,
        })),
      );
    await setJobs([{ id: 'suite', state: 'running' }]);
    await jobsCard.waitFor();
    assert.equal(
      await jobsCard.locator('.overview-summary').textContent(),
      '1',
    );
    assert.deepEqual(await jobEnds(), [
      {
        name: 'Verify suite',
        end: words.elapsed,
        tooltip: words.elapsed,
        dot: 'run',
      },
    ]);
    await setJobs([{ id: 'suite', state: 'completed' }]);
    await jobsCard.getByText(words.done, { exact: true }).waitFor();
    assert.deepEqual(await jobEnds(), [
      {
        name: 'Verify suite',
        end: words.done,
        tooltip: words.elapsed,
        dot: 'done',
      },
    ]);
    assert.equal(
      await jobsCard.locator('.overview-summary').count(),
      0,
      'with none running the card counts nothing',
    );
    // Running jobs first; of those that ended the latest come first and three show.
    await setJobs([
      { id: 'one', state: 'completed' },
      { id: 'two', state: 'completed' },
      { id: 'three', state: 'cancelled' },
      { id: 'four', state: 'failed' },
      { id: 'five', state: 'completed' },
      { id: 'six', state: 'running' },
    ]);
    await jobsCard.getByText('Verify six', { exact: true }).waitFor();
    assert.deepEqual(
      (await jobEnds()).map((row) => [row.name, row.end, row.dot]),
      [
        ['Verify six', words.elapsed, 'run'],
        ['Verify five', words.done, 'done'],
        ['Verify four', words.failed, 'fail'],
        ['Verify three', words.stopped, 'idle'],
      ],
    );
    assert.equal(
      await jobsCard.locator('.overview-summary').textContent(),
      '1',
    );
    await jobsCard.getByRole('button', { name: words.twoMore }).click();
    await jobsCard.getByText('Verify one', { exact: true }).waitFor();
    assert.equal((await jobEnds()).length, 6);
    // A row opens the mode, where the job's text is small and monospaced.
    await setJobs([
      {
        id: 'suite',
        state: 'completed',
        output: 'suite output',
      },
    ]);
    await jobsCard.locator('.overview-row').click();
    const jobOutput = page.locator('.jobs-output');
    await jobOutput.waitFor();
    const jobText = await page.evaluate(() => {
      const font = (selector) => {
        const style = getComputedStyle(document.querySelector(selector));
        return { size: parseFloat(style.fontSize), family: style.fontFamily };
      };
      return {
        title: font('.jobs-card .jobs-title'),
        command: font('.jobs-command'),
        output: font('.jobs-output'),
      };
    });
    assert.equal(
      await page.locator('.jobs-command').innerText(),
      '$ npm run suite',
    );
    assert.match(jobText.output.family, /mono/i);
    assert.match(jobText.command.family, /mono/i);
    assert(jobText.output.size < jobText.title.size, JSON.stringify(jobText));
    assert.deepEqual(errors, []);
    await page.reload();
    await page.locator(`${wbOverview} .overview-card`).first().waitFor();
    // A step that reports nothing for minutes sends no snapshot: the window counts its time,
    // in the overview, on the run's card and on the row of the agent at work.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        const going = {
          state: 'running',
          elapsed: '0s',
          since: Date.now() - 65_000,
        };
        const count = { total: 1, waiting: 0, done: 0, failed: 0, stopped: 0 };
        state.jobs = [
          {
            id: 'session1:wf',
            sessionId: 'session1',
            kind: 'agent',
            title: 'workflow deliver',
            output: '',
            outputPath: '',
            stopRequested: false,
            workflow: 'w0000000b',
            ...going,
          },
        ];
        state.workflows = [
          {
            id: 'w0000000b',
            sessionId: 'session1',
            jobId: 'session1:wf',
            name: 'deliver',
            status: 'running',
            phase: 'Write',
            done: 0,
            total: 1,
            phases: [{ title: 'Write', running: 1, ...count }],
            agents: [
              {
                index: 0,
                phase: 'Write',
                label: 'write the files',
                attempt: 1,
                tokens: 0,
                ...going,
              },
            ],
          },
        ];
      }),
    );
    const counts = async (selector) => {
      const time = page.locator(selector);
      const shown = await time.textContent();
      assert.match(shown, /1(m| 分) \d+(s| 秒)$/, selector);
      await page.waitForFunction(
        ([selector, shown]) =>
          document.querySelector(selector).textContent !== shown,
        [selector, shown],
      );
    };
    await jobsCard.locator('.overview-row').waitFor();
    await counts(
      'section.overview-card[aria-labelledby="overview-jobs"] [data-end-text]',
    );
    await jobsCard.locator('.overview-row').click();
    await page.locator('.jobs-card .agent-row').waitFor();
    await counts('.jobs-card .jobs-time');
    await counts('.jobs-card .agent-row-time');
    assert.deepEqual(errors, []);
    await page.reload();
    await page.locator(`${wbOverview} .overview-card`).first().waitFor();
    // A workflow's run is a job too. Its row says how many of its agents are done and the
    // phase it is in; in the mode its card has the run's bar, then its phases, each folding,
    // with a phase's agents as a subagent's rows: those running first, then failed, waiting, done.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.jobs = [
          {
            id: 'session1:wf',
            sessionId: 'session1',
            kind: 'agent',
            title: 'workflow compile',
            state: 'running',
            elapsed: '4m 10s',
            output: '',
            outputPath: '',
            stopRequested: false,
            workflow: 'w0000000a',
          },
        ];
        const agent = (index, phase, label, state, extra = {}) => ({
          index,
          phase,
          label,
          state,
          attempt: 1,
          tokens: 12000 * (index + 1),
          elapsed: '1m 5s',
          ...extra,
        });
        state.workflows = [
          {
            id: 'w0000000a',
            sessionId: 'session1',
            jobId: 'session1:wf',
            name: 'compile',
            status: 'running',
            phase: 'Write',
            done: 3,
            total: 8,
            phases: [
              {
                title: 'Find',
                total: 2,
                running: 0,
                waiting: 0,
                done: 2,
                failed: 0,
                stopped: 0,
              },
              {
                title: 'Write',
                total: 6,
                running: 1,
                waiting: 1,
                done: 1,
                failed: 1,
                stopped: 0,
              },
            ],
            agents: [
              agent(0, 'Find', 'find 1', 'done', {
                endedAt: 100,
                result: 'found two routes',
              }),
              agent(1, 'Find', 'find 2', 'done', {
                endedAt: 200,
                result: 'found none',
              }),
              agent(2, 'Write', 'write 1', 'done', {
                endedAt: 300,
                result: 'written',
                attempt: 2,
                agentId: 'wf-writer',
              }),
              agent(3, 'Write', 'write 2', 'failed', {
                place: 1,
                endedAt: 400,
                error: '429 slow down',
              }),
              agent(4, 'Write', 'write 2', 'running', { place: 2 }),
              agent(5, 'Write', 'write 3', 'queued', {
                elapsed: undefined,
                tokens: 0,
              }),
            ],
          },
        ];
        // The agents' own records: the core names each by its type and task alone
        const record = (id, status, workflow) => ({
          id,
          sessionId: 'session1',
          name: `workflow: do the work of ${id}`,
          description: `workflow: do the work of ${id}`,
          status,
          model: 'sample-code-model',
          tokens: 0,
          messages: [],
          ...(workflow
            ? {
                workflow: {
                  run: 'w0000000a',
                  name: 'compile',
                  phase: 'Write',
                  attempt: 1,
                  ...workflow,
                },
              }
            : {}),
        });
        state.agents = [
          record('wf-writer', 'completed', {
            label: 'write 1',
            index: 2,
            attempt: 2,
          }),
          record('wf-running', 'running', {
            label: 'write 2',
            index: 4,
            place: 2,
          }),
          {
            ...record('explorer', 'running'),
            name: 'explore: find every reconnect call',
            description: 'explore: find every reconnect call',
          },
        ];
      }),
    );
    await jobsCard.getByText('workflow compile', { exact: true }).waitFor();
    assert.equal(
      await jobsCard.locator('.overview-detail').textContent(),
      '3/8 · Write',
    );
    // In progress: a workflow's agent by its label over its run and phase, another by its type beside its task
    assert.deepEqual(
      await progress
        .locator('.overview-agent')
        .evaluateAll(
          (rows, twoSel) =>
            rows.map((row) => [
              row.querySelector('.overview-name').textContent,
              row.querySelector('small').textContent,
              !!row.querySelector(twoSel),
            ]),
          overviewTwo,
        ),
      [
        ['write 2 #2', 'compile › Write', true],
        ['explore', 'find every reconnect call', false],
      ],
    );
    // Its name comes before what it is doing, also when that is long
    const doing = 'Read(…/src/routes/internal/webhooks.ts)';
    const rename = (label, activity) =>
      page.evaluate(
        ([label, activity]) =>
          window.readabilityFixture.runtime.change((state) => {
            const agent = state.agents.find((one) => one.id === 'wf-running');
            agent.workflow.label = label;
            agent.activity = activity;
          }),
        [label, activity],
      );
    // A path that is longer than its room is cut, and whole in its tooltip
    for (const [label, cut] of [
      ['src/routes/teams.ts', false],
      ['src/routes/internal/organization-membership.ts', true],
    ]) {
      await rename(label, doing);
      const agentAtWork = progress
        .locator('.overview-agent')
        .filter({ hasText: `${label} #2` });
      await agentAtWork
        .locator('[data-end-text]')
        .getByText(doing, { exact: true })
        .waitFor();
      const placeFit = await agentAtWork.evaluate(rowFit);
      assert.deepEqual(
        [
          placeFit.nameCut,
          placeFit.nameTooltip,
          placeFit.endCut,
          placeFit.tooltip,
        ],
        [cut, `${label} #2`, true, doing],
      );
      assert.ok(
        placeFit.overflow <= 0.5 && placeFit.cardOverflow <= 0,
        JSON.stringify(placeFit),
      );
    }
    await rename('write 2', undefined);
    await progress.getByText('write 2 #2', { exact: true }).waitFor();
    await jobsCard.locator('.overview-row').click();
    const runBar = page.locator('.jobs-card [role="progressbar"]');
    await runBar.waitFor();
    assert.deepEqual(
      [
        await runBar.getAttribute('aria-valuenow'),
        await runBar.getAttribute('aria-valuemax'),
      ],
      ['3', '8'],
    );
    assert.equal(
      (await page.locator('.jobs-card .jobs-time').innerText()).replace(
        /\s+/g,
        ' ',
      ),
      `3/8 · ${words.runElapsed}`,
    );
    const phaseHeads = () =>
      page
        .locator('.jobs-card .jobs-group-toggle')
        .evaluateAll((nodes) =>
          nodes.map((node) => [
            node.textContent.replace(/\s+/g, ' ').trim(),
            node.getAttribute('aria-expanded'),
          ]),
        );
    // The phase with agents running or waiting is open; the one that is done is folded.
    assert.deepEqual(await phaseHeads(), [
      ['Find 2/2', 'false'],
      [`Write 1/6 · ${words.oneFailed}`, 'true'],
    ]);
    const agentRows = () =>
      page
        .locator('.jobs-card .agent-row')
        .evaluateAll((rows) =>
          rows.map((row) => [
            row.querySelector('.agent-row-name').textContent,
            row.querySelector('small').textContent,
            row.querySelector('i').dataset.state,
          ]),
        );
    assert.deepEqual(await agentRows(), [
      ['write 2 #2', words.running, 'run'],
      ['write 2 #1', '429 slow down', 'fail'],
      ['write 3', words.queued, 'idle'],
      [words.retried, 'written', 'done'],
    ]);
    await page.screenshot({
      animations: 'disabled',
      path: join(pictures, `workflow-jobs-${language}-${theme}.png`),
    });
    await page.locator('.jobs-card .jobs-group-toggle').first().click();
    assert.equal((await agentRows()).length, 6);
    // The subagents mode has the same rows, in the same type
    const type = (locator) =>
      locator.evaluate((node) => {
        const { fontSize, lineHeight } = getComputedStyle(node);
        return [fontSize, lineHeight];
      });
    const inRun = await type(
      page.locator('.jobs-card .agent-row-name').first(),
    );
    const inSubagents = page
      .locator('[data-drawer-mode="subagents"] .agent-row-name')
      .first();
    await page.locator('button[data-mode="agents"]').click();
    await inSubagents.waitFor();
    assert.deepEqual(await type(inSubagents), inRun);
    await page.locator('button[data-mode="jobs"]').click();
    await runBar.waitFor();
    // One that waits for an approval has the dot and the words it has in the subagents mode, not those of one at work
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.workflows[0].agents[4].agentId = 'wf-running';
        state.interactions = [
          {
            id: 'wf-approval',
            sessionId: 'session1',
            kind: 'approval',
            title: 'execute needs your permission',
            tool: 'execute',
            command: 'npm test',
            status: 'pending',
            revision: 1,
            origin: { agent: 'wf-running', name: 'workflow' },
          },
        ];
      }),
    );
    const waitingRow = page
      .locator('.jobs-card .agent-row')
      .filter({ hasText: 'write 2 #2' });
    await waitingRow
      .getByText(words.waitingApproval, { exact: true })
      .waitFor();
    assert.deepEqual(
      [
        await waitingRow.locator('i').getAttribute('data-state'),
        await waitingRow.getAttribute('title'),
      ],
      ['wait', 'npm test'],
    );
    // Its request says whose it is, where it is answered
    assert.deepEqual(await page.locator(requestFrom).allTextContents(), [
      'compile › Write · write 2 #2',
    ]);
    // A run that ended long ago, under many jobs, comes into view from its row of the card, and the keyboard with it
    // once the overview has stepped aside
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.interactions = [];
        Object.assign(state.workflows[0], { status: 'done' });
        Object.assign(state.jobs[0], { state: 'completed', endedAt: 1 });
        state.jobs.push(
          ...Array.from({ length: 40 }, (_, at) => ({
            id: `session1:c${at}`,
            sessionId: 'session1',
            kind: 'command',
            title: `command ${at}`,
            command: `echo ${at}`,
            state: 'completed',
            elapsed: '1s',
            endedAt: 100 + at,
            output: '',
            outputPath: '',
            stopRequested: false,
          })),
        );
      }),
    );
    await page.locator('button[data-mode="jobs"]').click();
    await jobsCard.locator('.overview-more').click();
    await jobsCard
      .locator('.overview-row')
      .filter({ hasText: 'workflow compile' })
      .click();
    await jobsCard.waitFor({ state: 'hidden' });
    await settle();
    assert.deepEqual(
      await page
        .locator('.jobs-card[data-job="session1:wf"]')
        .evaluate((card) => {
          const box = card.closest('.jobs-list').getBoundingClientRect();
          const own = card.getBoundingClientRect();
          return [
            own.top >= box.top && own.top < box.bottom,
            card
              .querySelector('.jobs-card-toggle')
              .isSameNode(document.activeElement),
          ];
        }),
      [true, true],
    );
    assert.deepEqual(errors, []);
    await page.reload();
    await page.locator(`${wbOverview} .overview-card`).first().waitFor();
    await setJobs([]);
    await jobsCard.waitFor({ state: 'detached' });

    // A plan whose every step is done is not in progress: with nothing else at work
    // there is no card at all.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        const session = state.sessions.find((item) => item.id === 'session1');
        session.todos = [
          { id: 'step-1', text: 'Trace the reconnect', status: 'completed' },
          { id: 'step-2', text: 'Add the regression', status: 'completed' },
        ];
        state.agents = [];
      }),
    );
    await settle();
    assert.equal(
      await progress.count(),
      0,
      `a finished plan alone draws no card (${language})`,
    );
    // A subagent at work: the card is there for it, and the finished plan is neither
    // counted nor shown.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.agents = [
          {
            id: 'overview-agent',
            sessionId: 'session1',
            name: 'explore: find every reconnect call',
            description: 'explore: find every reconnect call',
            status: 'running',
            model: 'sample-code-model',
            tokens: 0,
            messages: [],
          },
        ];
      }),
    );
    await progress.waitFor();
    assert.equal(
      await progress.locator('.overview-summary').textContent(),
      words.oneSubagent,
    );
    assert.equal(await planRows.count(), 0);
    // A step still to do: the plan is in progress again, with that step.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.sessions.find((item) => item.id === 'session1').todos[1].status =
          'pending';
      }),
    );
    await planRows.first().waitFor();
    assert.equal(
      await progress.locator('.overview-summary').textContent(),
      words.planAndSubagent,
    );
    // Every step shows: the done one checked, the next one with the dot of the step at
    // work; the first row says it is the plan
    assert.deepEqual(await planSteps(), [
      {
        text: 'Trace the reconnect',
        mark: 'check',
        current: null,
        end: words.plan,
      },
      { text: 'Add the regression', mark: 'run', current: 'step', end: null },
    ]);

    // A long plan folds to five steps around the one at work, the rest behind show more
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.sessions.find((item) => item.id === 'session1').todos =
          Array.from({ length: 8 }, (_, index) => ({
            id: 'long-' + index,
            text: 'Step ' + (index + 1),
            status:
              index < 4 ? 'completed' : index === 4 ? 'running' : 'pending',
          }));
      }),
    );
    await progress.getByText('Step 5', { exact: true }).waitFor();
    assert.deepEqual(
      (await planSteps()).map((step) => [step.text, step.mark, step.current]),
      [
        ['Step 3', 'check', null],
        ['Step 4', 'check', null],
        ['Step 5', 'run', 'step'],
        ['Step 6', 'pending', null],
        ['Step 7', 'pending', null],
      ],
    );
    const morePlan = progress.locator('.overview-more');
    assert.equal(await morePlan.textContent(), words.threeMore);
    await morePlan.click();
    await progress.getByText('Step 8', { exact: true }).waitFor();
    assert.equal(await planRows.count(), 8);
    assert.equal(await morePlan.textContent(), words.less);
    // Every step fits its row: the card is not widened by a long one
    const widest = await planRows.evaluateAll((rows) =>
      Math.max(
        ...rows.map(
          (row) =>
            row.getBoundingClientRect().right -
            row.closest('.overview-body').getBoundingClientRect().right,
        ),
      ),
    );
    assert.ok(widest <= 0.5, String(widest));
    await page.screenshot({
      path: `artifacts/overview-plan-${language}.png`,
      clip: await progress.boundingBox(),
    });
    await morePlan.click();
    assert.equal(await planRows.count(), 5);

    // The context card: its tokens are how full the model's window is, used of the
    // window, as the percentage above them says; cost and cache stay.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.sessions.find((item) => item.id === 'session1').meters = {
          input: 912_300,
          output: 41_200,
          cacheRead: 456_150,
          cost: '$0.04',
          contextInput: 14_100,
          contextWindow: 128_000,
        };
      }),
    );
    const context = page.locator('#overview-context');
    await context
      .locator('.overview-summary')
      .getByText('11%', { exact: true })
      .waitFor();
    if (
      (await context.locator('button').getAttribute('aria-expanded')) !== 'true'
    )
      await context.locator('button').click();
    const facts = await page
      .locator('#overview-context-body dl')
      .evaluate((list) =>
        Object.fromEntries(
          [...list.querySelectorAll('dt')].map((term) => [
            term.textContent,
            term.nextElementSibling?.textContent,
          ]),
        ),
      );
    assert.equal(facts[words.tokens], '14.1k / 128.0k');
    assert.equal(facts[words.cost], '$0.04');
    assert.equal(facts[words.cache], '50.0%');
    assert.ok(
      !Object.values(facts).some((value) => value?.includes('↑')),
      'not the tokens sent and received over the whole session',
    );

    // A subagent waiting for an approval says so in the design's words, with the
    // orange dot; what it asked to run is the row's tooltip.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.agents[0].status = 'waiting';
        state.interactions = [
          {
            id: 'agent-approval',
            sessionId: 'session1',
            kind: 'approval',
            title: 'execute needs your permission',
            tool: 'execute',
            command: 'rm -rf dist',
            status: 'pending',
            revision: 1,
            origin: { agent: 'overview-agent', name: 'explore' },
          },
        ];
      }),
    );
    const agentRow = progress.locator('.overview-row').filter({
      has: page.locator('.overview-name').getByText('explore', { exact: true }),
    });
    await agentRow
      .locator('.overview-end')
      .getByText(words.waitingApproval, { exact: true })
      .waitFor();
    assert.equal(await agentRow.getAttribute('title'), 'rm -rf dist');
    assert.equal(
      await agentRow.locator('.overview-end').textContent(),
      words.waitingApproval,
      'the command is not in the row',
    );
    assert.equal(
      await agentRow.locator('.overview-dot').getAttribute('data-state'),
      'wait',
    );
    // Any other request is waited on in the words every waiting subagent has.
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.interactions = [
          {
            id: 'agent-question',
            sessionId: 'session1',
            kind: 'question',
            title: 'Which target should the build use?',
            choices: ['debug', 'release'],
            status: 'pending',
            revision: 1,
            origin: { agent: 'overview-agent', name: 'explore' },
          },
        ];
      }),
    );
    await agentRow
      .locator('.overview-end')
      .getByText(words.waiting, { exact: true })
      .waitFor();
    assert.equal(
      await agentRow.getAttribute('title'),
      'Which target should the build use?',
    );
    assert.equal(
      await agentRow.locator('[data-end-text]').getAttribute('title'),
      'Which target should the build use?',
      'the tooltip over the words is the request too',
    );
    const waitingFit = await agentRow.evaluate(rowFit);
    assert.ok(waitingFit.overflow <= 0.5, JSON.stringify(waitingFit));
    assert.equal(waitingFit.nameCut, false);
    assert.equal(waitingFit.endCut, false, 'the waiting words are whole');

    // A long activity is cut short inside the card, as a 1400-pixel window showed it: the
    // name stays whole, a share of what the subagent was sent to do stays, and the
    // activity ends in an ellipsis with all of it in the tooltip.
    const activity =
      'Bash(npm run test -- --reporter=dot --test-name-pattern="reconnect after close")';
    await page.evaluate(
      (activity) =>
        window.readabilityFixture.runtime.change((state) => {
          state.interactions = [];
          state.agents = [
            {
              id: 'busy-agent',
              sessionId: 'session1',
              name: 'general-purpose: clean the build directory and rebuild',
              description:
                'general-purpose: clean the build directory and rebuild',
              status: 'running',
              activity,
              model: 'sample-code-model',
              tokens: 0,
              messages: [],
            },
          ];
        }),
      activity,
    );
    const busyRow = progress.locator('.overview-row').filter({
      has: page
        .locator('.overview-name')
        .getByText('general-purpose', { exact: true }),
    });
    await busyRow
      .locator('[data-end-text]')
      .getByText(activity, { exact: true })
      .waitFor();
    const busyFit = await busyRow.evaluate(rowFit);
    assert.ok(
      busyFit.overflow <= 0.5 && busyFit.cardOverflow <= 0,
      `nothing runs past the row or the card: ${JSON.stringify(busyFit)}`,
    );
    assert.equal(busyFit.nameCut, false, 'the name is whole');
    assert.ok(busyFit.detail >= 40, 'a share of the description stays');
    assert.deepEqual(
      [busyFit.endCut, busyFit.ellipsis, busyFit.tooltip],
      [true, 'ellipsis', activity],
    );
    // The same subagent waiting for an approval: the state words fit whole beside the
    // default subagent's name, and the long command is only in the tooltips.
    const command = `npm run test -- --reporter=dot ${'--flag '.repeat(20)}`;
    await page.evaluate(
      (command) =>
        window.readabilityFixture.runtime.change((state) => {
          state.agents[0].status = 'waiting';
          state.interactions = [
            {
              id: 'busy-approval',
              sessionId: 'session1',
              kind: 'approval',
              title: 'execute needs your permission',
              tool: 'execute',
              command,
              status: 'pending',
              revision: 1,
              origin: { agent: 'busy-agent', name: 'general-purpose' },
            },
          ];
        }),
      command,
    );
    await busyRow
      .locator('[data-end-text]')
      .getByText(words.waitingApproval, { exact: true })
      .waitFor();
    const askingFit = await busyRow.evaluate(rowFit);
    assert.ok(askingFit.overflow <= 0.5, JSON.stringify(askingFit));
    assert.deepEqual(
      [askingFit.nameCut, askingFit.endCut, askingFit.tooltip],
      [false, false, command],
    );
    assert.equal(await busyRow.getAttribute('title'), command);

    // Live thinking summary shows untranslated in Overview and prioritizes in Subagents drawer list,
    // falling back to the assigned description once finished.
    const thinkingSummary = 'Checking schema for plans/1.json';
    await page.evaluate(
      (thinkingSummary) =>
        window.readabilityFixture.runtime.change((state) => {
          state.interactions = [];
          state.agents = [
            {
              id: 'busy-agent',
              sessionId: 'session1',
              name: 'general-purpose: clean the build directory and rebuild',
              description:
                'general-purpose: clean the build directory and rebuild',
              status: 'running',
              activity: thinkingSummary,
              model: 'sample-code-model',
              tokens: 0,
              messages: [],
            },
          ];
        }),
      thinkingSummary,
    );
    await busyRow
      .locator('[data-end-text]')
      .getByText(thinkingSummary, { exact: true })
      .waitFor();
    // While a subagent is at work the button's name says so after the mode's name.
    const subagentsToggle = page.getByRole('button', {
      name: new RegExp(`^${words.subagentsPanel}`),
    });
    assert.equal(
      await subagentsToggle.getAttribute('aria-label'),
      words.subagentsRunning,
    );
    await subagentsToggle.click();
    const drawerRow = page.locator('.agent-row').first();
    await drawerRow
      .locator('.agent-row-text small')
      .getByText(thinkingSummary, { exact: true })
      .waitFor();
    await page.evaluate(() =>
      window.readabilityFixture.runtime.change((state) => {
        state.agents[0].status = 'completed';
        state.agents[0].activity = 'done';
      }),
    );
    await drawerRow
      .locator('.agent-row-text small')
      .getByText('clean the build directory and rebuild', { exact: true })
      .waitFor();
    await subagentsToggle.click();

    assert.deepEqual(errors, []);
    await page.close();
  }

  // The changes card in the live app. A read GitHub does not answer, as when the computer
  // is offline, keeps the pull requests and the button the last read of the branch found,
  // with the repository's new numbers; a read that says signed out does not.
  const page = await browser.newPage({ viewport: { width: 800, height: 950 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${server.resolvedUrls.local[0]}test/overview-pulls-ui.html`);
  await page.locator('aside.overview').waitFor();
  const git = (files) => ({
    repository: true,
    branch: 'fix/reconnect',
    defaultBranch: 'main',
    github: 'acme/orbit',
    files,
    additions: files * 10,
    deletions: files,
    ahead: 1,
    unpushed: 0,
  });
  const pull = {
    number: 186,
    title: 'Fix the reconnect race',
    url: 'https://github.com/acme/orbit/pull/186',
    state: 'open',
    draft: true,
    headRef: 'fix/reconnect',
    checks: 'failing',
    failedRunId: 4021,
  };
  // The reader answers this from now on; the window asks again when it gains the focus.
  const read = async (answer) => {
    const before = await page.evaluate(() => window.pullsFixture.reads());
    await page.evaluate((answer) => {
      window.pullsFixture.answer(answer);
      window.dispatchEvent(new Event('focus'));
    }, answer);
    await page.waitForFunction(
      (before) => window.pullsFixture.reads() > before,
      before,
    );
  };
  const card = page.locator(
    'section.overview-card[aria-labelledby="overview-changes"]',
  );
  const title = card.getByRole('button', {
    name: 'Fix the reconnect race',
    exact: true,
  });
  const update = card.getByRole('button', { name: 'update pr', exact: true });
  await read({ git: git(2), access: 'ready', current: pull, recent: [] });
  await title.waitFor();
  await update.waitFor();
  await read({ git: git(4), access: 'unreachable', current: null, recent: [] });
  await card.getByText('+40', { exact: true }).waitFor();
  assert.equal(await title.count(), 1, 'the pull request read before stays');
  assert.equal(await update.count(), 1, 'and so does the button');
  await read({ git: git(4), access: 'signed-out', current: null, recent: [] });
  await title.waitFor({ state: 'detached' });
  assert.equal(await update.count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(
    'overview cards: in progress, context, waiting subagents, long activities and pull requests offline, in English and Chinese',
  );
} finally {
  await browser?.close();
  await server.close();
}
