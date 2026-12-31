// Exercise the renderer and worker against an isolated, abortable model in both builds.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  auditNow,
  describeFindings,
} from '../../workbench/test/helpers/conformance.mjs';
import { launchDesktop } from './helpers/launch.mjs';
import { readModelRequests } from './helpers/model-requests.mjs';
import { closeNativeSettings } from './helpers/native-settings.mjs';
import { patience } from './helpers/patience.mjs';
import { setViewport } from './helpers/viewport.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
async function verify(language) {
  const zh = language === 'zh-CN';
  const words = (english, chinese) => (zh ? chinese : english);
  const firstText = words('start this conversation', '开始会话验收');
  const queued = (i) => words('queued ' + i, '第 ' + i + ' 条输入');
  const overflow = words('draft eleven', '第十一条草稿');
  const edited = words('edited ten', '修改后的第十条');
  const queueDone = words('finished the queue', '已处理队列');
  const topic = words('verify the queue', '验证输入队列');
  const reviewReason = words('the queue test passed', '队列用例通过 · CASE-42');
  const loopPrompt = words('check the queue', '检查排队消息');
  const loopReply = words('checked the queue', '已检查排队消息');
  const editLabel = words('edit queued message', '编辑排队消息');
  const stepDone = words('ported one file', '已移植一个文件');
  const temp = await mkdtemp(join(tmpdir(), 'circle-session-controls-'));
  const journal = join(temp, 'requests.jsonl'),
    fixture = join(temp, 'model.json'),
    data = join(temp, 'data');
  const output = join(
    root,
    'artifacts',
    'session-controls',
    process.env.CIRCLE_DESKTOP_EXECUTABLE ? 'packaged' : 'development',
    language,
  );
  const answer = (id, content, tool_calls) => ({
    message: { id, role: 'assistant', content, tool_calls },
  });
  let app, page;
  try {
    await mkdir(output, { recursive: true });
    await mkdir(join(data, 'runtime-home', 'cache'), { recursive: true });
    await writeFile(
      join(data, 'runtime-home', 'cache', 'models-dev.json'),
      JSON.stringify({ schema: 'circle.models-dev/v1', providers: {} }),
    );
    await writeFile(
      fixture,
      JSON.stringify({
        requestsPath: journal,
        replies: [
          { waitForAbort: true },
          { waitForAbort: true },
          answer('reply', queueDone),
          answer('goal-work', reviewReason),
          answer(
            'review',
            JSON.stringify({ status: 'complete', reason: reviewReason }),
          ),
          answer('loop-work', loopReply),
          answer('docs', '', [
            {
              id: 'lookup',
              name: 'skill',
              args: { name: 'circle-help', reference: 'docs/usage.md' },
            },
          ]),
          answer('read-help', 'read the installed guide'),
          // The goal between its turns, in the overview's card and in the row: a turn of it, a
          // review that is still asked, and after that a turn with the changed text
          ...['card', 'row'].flatMap((place) => [
            answer(place + '-work', stepDone),
            { waitForAbort: true },
            { waitForAbort: true },
          ]),
        ],
      }),
    );
    const env = {
      ...process.env,
      CIRCLE_HOME: join(temp, 'home'),
      CIRCLE_WORKBENCH_DATA_DIR: data,
      CIRCLE_WORKBENCH_MODE: 'live',
      CIRCLE_WORKBENCH_LANGUAGE: language,
      CIRCLE_WORKBENCH_BACKGROUND_TEST: '1',
      CIRCLE_WORKBENCH_TEST_PROFILE: '{}',
      CIRCLE_DESKTOP_RUNTIME_FIXTURE: fixture,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await launchDesktop({
      chromiumSandbox: true,
      executablePath:
        process.env.CIRCLE_DESKTOP_EXECUTABLE ??
        createRequire(import.meta.url)('electron'),
      args: [resolve(process.env.CIRCLE_DESKTOP_APP_PATH ?? root)],
      cwd: root,
      env,
      timeout: patience(45000),
    });
    page = await app.firstWindow();
    const firstField = page.locator('textarea[aria-label]').first();
    await firstField.waitFor({ state: 'attached' });
    const coldStart = await firstField.evaluate((field) => ({
      lang: document.documentElement.lang,
      label: field.getAttribute('aria-label'),
    }));
    assert.deepEqual(coldStart, {
      lang: zh ? 'zh-CN' : 'en',
      label: words('message', '消息'),
    });
    // Observe bootstrap from an empty DOM, before a runtime snapshot paints any controls.
    await page.addInitScript(() => {
      const first = new MutationObserver(() => {
        const input = document.querySelector('textarea[aria-label]');
        if (!input) return;
        window.__firstComposer = {
          lang: document.documentElement.lang,
          label: input.getAttribute('aria-label'),
        };
        first.disconnect();
      });
      first.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      globalThis.__acceptanceWindowShown = win.isVisible();
      win.on('show', () => {
        globalThis.__acceptanceWindowShown = true;
      });
    });
    await page.reload();
    page.setDefaultTimeout(patience(15000));
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const field = { name: words('message', '消息'), exact: true };
    await page.waitForFunction(() => Boolean(window.__firstComposer));
    assert.deepEqual(await page.evaluate(() => window.__firstComposer), {
      lang: zh ? 'zh-CN' : 'en',
      label: field.name,
    });
    if (zh) await page.screenshot({ path: join(output, 'startup.png') });
    const conversation = page.locator('.conversation');
    const box = conversation.getByRole('textbox', field);
    const send = async (value, key = 'Enter') => {
      await box.fill(value);
      await box.press(key);
    };
    const requests = async () => {
      try {
        return await readModelRequests(journal);
      } catch (e) {
        if (e.code === 'ENOENT') return [];
        throw e;
      }
    };
    const wait = async (check, label) => {
      const deadline = Date.now() + patience(15000);
      while (!(await check())) {
        assert(Date.now() < deadline, label);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const row = (text) =>
      page
        .locator('.queue-list li')
        .filter({ has: page.getByText(text, { exact: true }) });
    const action = async (text, name) => {
      await row(text)
        .getByRole('button', {
          name: words('queued message actions', '排队消息操作'),
        })
        .click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    const initial = page.getByRole('textbox', field);
    await initial.fill(firstText);
    await initial.press('Enter');
    await wait(
      async () => (await requests()).length === 1,
      'initial foreground request',
    );
    // The worker can start before the home composer hands off to the conversation.
    const firstUser = (await requests())[0].messages.find(
      (message) => message.role === 'user' && message.content === firstText,
    );
    assert.ok(firstUser);
    await conversation
      .locator('.message.user')
      .getByText(firstUser.content, { exact: true })
      .waitFor();
    for (let i = 1; i <= 10; i++) {
      await send(queued(i), i === 1 ? 'Alt+Enter' : 'Enter');
      await row(queued(i)).waitFor();
    }
    await send(overflow, 'Enter');
    await row(overflow).waitFor();
    assert.equal(await box.inputValue(), '');
    assert.equal(
      await page
        .getByText(
          words('up to 10 messages can be queued', '最多可排队 10 条消息'),
          { exact: false },
        )
        .count(),
      0,
    );
    if (zh) {
      await row(queued(10))
        .getByRole('button', { name: '排队消息操作' })
        .click();
      for (const label of ['编辑排队消息', '发送到此条', '移除这条消息']) {
        await page
          .getByRole('menuitem', { name: label, exact: true })
          .waitFor();
      }
      await page.screenshot({ path: join(output, 'queue-menu.png') });
      await page.keyboard.press('Escape');
    }
    await action(queued(10), editLabel);
    await page.getByRole('textbox', { name: editLabel }).fill(edited);
    await page
      .getByRole('button', {
        name: words('save queued message', '保存排队消息'),
      })
      .click();
    await row(edited).waitFor();
    await action(queued(9), words('remove queued message', '移除这条消息'));
    await row(queued(9)).waitFor({ state: 'detached' });
    await action(queued(2), words('send through here', '发送到此条'));
    await wait(
      async () => (await requests()).length === 2,
      'selected prefix reached model',
    );
    const userMessages = (r) =>
      r.messages
        .filter((m) => m.role === 'user' && !m.internal)
        .map((m) => m.content);
    assert.deepEqual(userMessages((await requests())[1]), [
      firstText,
      queued(1),
      queued(2),
    ]);
    await action(overflow, words('send through here', '发送到此条'));
    await page.getByText(queueDone, { exact: true }).waitFor();
    assert.deepEqual(userMessages((await requests())[2]).slice(-2), [
      edited,
      overflow,
    ]);
    const pinned = page.locator('.prompt-navigation');
    for (const [current, previous] of [
      [overflow, edited],
      [edited, queued(8)],
    ]) {
      await wait(
        async () => (await pinned.textContent()) === current,
        'current prompt ' + current,
      );
      await pinned.click();
      await wait(
        async () => (await pinned.textContent()) === previous,
        'previous prompt ' + previous,
      );
      const offset = await page
        .locator('.message.user')
        .filter({ hasText: current })
        .last()
        .evaluate(
          (el) =>
            el.closest('[data-message-id]').getBoundingClientRect().top -
            document.querySelector('.transcript').getBoundingClientRect().top,
        );
      assert(Math.abs(offset) <= 2, 'original message aligned at ' + offset);
    }
    for (const theme of ['light', 'dark']) {
      await send('/themes ' + theme);
      await page.waitForFunction(
        (value) => document.documentElement.dataset.theme === value,
        theme,
      );
      await page.screenshot({ path: join(output, theme + '.png') });
    }
    await send('/goal ' + topic);
    await wait(
      async () => (await requests()).length === 5,
      'goal work and review',
    );
    // The review is the conversation's own next request: the same tools, and one message more
    const [work, review] = (await requests()).slice(3, 5);
    assert.deepEqual(review.tools, work.tools);
    assert.match(review.messages.at(-1).content, /circle-goal-review/);
    await send('/goal');
    await page
      .getByText(zh ? /目标已完成/ : /goal complete/)
      .first()
      .waitFor();
    // What /goal answered stays in the conversation, a line for each thing it says
    const standing = conversation.locator('.transcript-notice').filter({
      hasText: zh ? '最近一次复核' : 'last review',
    });
    await standing.waitFor();
    assert.ok(
      (await standing.innerText()).split('\n').length >= 3,
      await standing.innerText(),
    );
    if (zh) {
      for (const [languageName, lang, expected, old] of [
        ['English', 'en', 'goal complete', '目标已完成'],
        ['简体中文', 'zh-CN', '目标已完成', 'goal complete'],
      ]) {
        await page.keyboard.press(
          process.platform === 'darwin' ? 'Meta+,' : 'Control+,',
        );
        await page
          .locator('.settings-dialog')
          .getByRole('radio', { name: languageName, exact: true })
          .click();
        await page.waitForFunction(
          (value) => document.documentElement.lang === value,
          lang,
        );
        assert.equal(await closeNativeSettings(page), true);
        const notices = conversation.locator('.transcript-notice');
        await notices.filter({ hasText: expected }).first().waitFor();
        assert.equal(await notices.filter({ hasText: old }).count(), 0);
        assert(
          (await notices.allTextContents()).some((text) =>
            text.includes(reviewReason),
          ),
        );
      }
    }
    await send('/loop 5m ' + loopPrompt);
    await page.getByText(loopReply, { exact: true }).waitFor();
    await send('/loop');
    await page
      .getByText(zh ? /5 分钟.*下次执行/ : /5m/)
      .first()
      .waitFor();
    if (zh) {
      await page
        .getByText(/5 分钟.*下次执行/)
        .first()
        .scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, 'goal-loop.png') });
      await send('/hotkeys');
      await page
        .getByText('立即发送排队消息和当前草稿', { exact: true })
        .waitFor();
      await page.keyboard.press('Escape');
    }
    await send('/loop stop missing');
    await page
      .getByText(
        words(
          'unknown loop · /loop lists this session’s loops',
          '找不到这个循环。输入 /loop 查看当前会话的循环。',
        ),
        { exact: false },
      )
      .first()
      .waitFor();
    await send('/goal --budget invalid');
    await page
      .getByText(
        words(
          'usage: /goal --budget TOKENS OBJECTIVE',
          '用法：/goal --budget 数量 目标',
        ),
        { exact: false },
      )
      .first()
      .waitFor();
    // A refused goal is not lost: the line is back in the message box
    await wait(
      async () => (await box.inputValue()) === '/goal --budget invalid',
      'the refused goal is back in the box',
    );
    await page.screenshot({ path: join(output, 'commands.png') });
    await send(words('read the bundled usage guide', '读取离线帮助'));
    await page.getByText('read the installed guide', { exact: true }).waitFor();
    assert(
      (await requests())
        .at(-1)
        .messages.some(
          (m) =>
            m.role === 'tool' &&
            m.content.includes('Manage the queue') &&
            m.content.includes('/goal'),
        ),
    );
    // A goal is paused between its turns, changed, resumed and cleared by its buttons, once in the
    // card of the overview and once, with the overview closed, in the row above the message box
    const card = page.locator(
      'section.overview-card[aria-labelledby="overview-goal"]',
    );
    const goalRow = page.locator('.ch-goal--above');
    const press = (place, english, chinese) =>
      place
        .getByRole('button', { name: words(english, chinese), exact: true })
        .click();
    const fromMenu = async (english, chinese) => {
      await press(goalRow, 'goal actions', '目标操作');
      await page
        .getByRole('menuitem', { name: words(english, chinese), exact: true })
        .click();
    };
    // Said in the conversation, once
    const said = async (event, text) => {
      const lines = conversation
        .locator('.transcript-notice')
        .filter({ hasText: event })
        .filter({ hasText: text });
      await lines.first().waitFor();
      assert.equal(await lines.count(), 1, String(event));
    };
    const goalJourney = async (place, by, theme) => {
      const base = (await requests()).length;
      const text = words('port the parser', '移植解析器') + ' · ' + by.name;
      // A text that begins with a dash stays a text
      const changed =
        '-- ' + words('port the printer', '移植打印器') + ' · ' + by.name;
      await send('/themes ' + theme);
      await page.waitForFunction(
        (value) => document.documentElement.dataset.theme === value,
        theme,
      );
      await send('/goal ' + text);
      await wait(
        async () => (await requests()).length === base + 2,
        'the review of the first turn',
      );
      assert.match(
        (await requests()).at(-1).messages.at(-1).content,
        /circle-goal-review/,
      );
      await place.getByText(text, { exact: true }).first().waitFor();
      assert.equal(
        await conversation
          .getByRole('button', {
            name: words('pause conversation', '暂停对话'),
          })
          .count(),
        0,
        'no turn runs that the message box could stop',
      );
      // The loop that was started before is said beside the goal
      await place
        .getByText(
          words(
            /^loop active · next \d\d:\d\d$/,
            /^循环执行中 · 下次 \d\d:\d\d$/,
          ),
        )
        .waitFor();
      await page.screenshot({
        path: join(output, 'goal-' + by.name + '-active.png'),
      });
      await by.pause();
      await by.paused.waitFor();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await said(words(/^goal paused/, /^目标已暂停/), text);
      assert.equal(
        (await requests()).length,
        base + 2,
        'a paused goal asks the model nothing',
      );
      await by.edit();
      const field = page
        .locator('.ch-goal-form')
        .getByRole('textbox', { name: words('goal', '目标'), exact: true });
      assert.equal(await field.inputValue(), text);
      await field.fill(changed);
      await page.screenshot({
        path: join(output, 'goal-' + by.name + '-edit.png'),
      });
      await press(page.locator('.ch-goal-form'), 'save', '保存');
      await place.getByText(changed, { exact: true }).first().waitFor();
      // The hidden Linux window may not paint a new frame after the editor closes
      // and the goal clock stops. Check the paused layout without waiting for pixels.
      const findings = await auditNow(page);
      assert.equal(findings.length, 0, describeFindings(findings));
      assert.equal((await requests()).length, base + 2, 'it stays paused');
      await by.resume();
      await wait(
        async () => (await requests()).length === base + 3,
        'the goal goes on',
      );
      const asked = (await requests()).at(-1).messages.at(-1).content;
      assert.ok(asked.startsWith('Work toward this goal: ' + changed), asked);
      assert.equal(asked.includes(text), false);
      await by.clear();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await said(words(/^goal cleared/, /^目标已清除/), changed);
      assert.equal((await requests()).length, base + 3, 'its turn stopped');
    };
    // A display of 1024 pixels, as the Windows runner has, opens a window in which the overview has
    // no room beside the conversation: the goal is in the row there, and has no card
    await setViewport(app, page, { width: 1280, height: 800 });
    await page.locator('aside.overview').waitFor();
    assert.equal(await goalRow.count(), 0);
    await goalJourney(
      card,
      {
        name: 'card',
        pause: () => press(card, 'pause', '暂停'),
        paused: card.getByRole('button', {
          name: words('resume', '继续'),
          exact: true,
        }),
        edit: () => press(card, 'edit', '修改'),
        resume: () => press(card, 'resume', '继续'),
        clear: () => press(card, 'clear', '清除'),
      },
      'light',
    );
    // Closed, the overview leaves its place to the row
    await page.locator('.ch-wb-modes > [data-mode="overview"]').first().click();
    await goalRow.waitFor();
    assert.equal(await card.count(), 0);
    await goalJourney(
      goalRow,
      {
        name: 'row',
        pause: () => press(goalRow, 'pause goal', '暂停目标'),
        paused: goalRow.getByRole('button', {
          name: words('resume goal', '继续目标'),
          exact: true,
        }),
        edit: () => fromMenu('edit', '修改'),
        resume: () => press(goalRow, 'resume goal', '继续目标'),
        clear: () => fromMenu('clear', '清除'),
      },
      'dark',
    );
    assert.deepEqual(errors, []);
    const hiddenWindow = await app.evaluate(
      () => globalThis.__acceptanceWindowShown === false,
    );
    assert.equal(
      hiddenWindow,
      true,
      'the isolated test should not display a window on the user desktop',
    );
    const receipt = {
      hiddenWindow,
      coldStart,
      packaged: (await page.evaluate(() => window.circleDesktop.info()))
        .packaged,
      language,
      firstComposer: await page.evaluate(() => window.__firstComposer),
      requests: (await requests()).length,
      queueLimit: 10,
      prefix: 2,
      navigationClicks: 2,
      offlineGuide: true,
      output,
    };
    await writeFile(
      join(output, 'receipt.json'),
      JSON.stringify(receipt, null, 2) + '\n',
    );
    console.log(JSON.stringify(receipt));
  } catch (error) {
    if (page)
      await page
        .screenshot({ path: join(output, 'failed.png') })
        .catch(() => {});
    throw error;
  } finally {
    await app?.close();
    await rm(temp, { recursive: true, force: true });
  }
}
const requested = process.env.CIRCLE_WORKBENCH_LANGUAGE;
for (const language of requested
  ? [requested.startsWith('zh') ? 'zh-CN' : 'en-US']
  : ['zh-CN', 'en-US'])
  await verify(language);
