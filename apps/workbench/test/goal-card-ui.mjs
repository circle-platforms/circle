import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The conversation's goal in the window: a card of the overview, or a row above the message box
// while the overview is not drawn, always one of the two. What a press sends and how often, where
// the keyboard goes, and what becomes of words typed in a form when the overview closes, the window
// changes its width or the goal changes under them.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-goal-card-')));
await mkdir(output, { recursive: true });
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 900, height: 700 };
const OBJECTIVE =
  'Fix the response that is lost on reconnect: closing a session and connecting again must keep what is pending';
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const [theme, locale] of [
    ['light', 'en'],
    ['dark', 'zh-CN'],
  ]) {
    const w = (en, cn) => (locale === 'zh-CN' ? cn : en);
    const page = await browser.newPage({ viewport: WIDE });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(
      `${server.resolvedUrls.local[0]}test/goal-card-ui.html?theme=${theme}&locale=${locale}`,
    );
    const overview = page.locator('aside.overview');
    await overview.waitFor();
    const fixture = (method, ...args) =>
      page.evaluate(
        ([name, given]) => window.goalFixture[name](...given),
        [method, args],
      );
    const sent = () =>
      page.evaluate(() => window.goalFixture.commands.map((one) => one.args));
    const card = page.locator(
      'section.overview-card[aria-labelledby="overview-goal"]',
    );
    const row = page.locator('.ch-goal--above');
    const form = page.locator('.ch-goal-form');
    const text = form.getByRole('textbox', {
      name: w('goal', '目标'),
      exact: true,
    });
    const budget = form.getByRole('spinbutton');
    const composer = page.getByRole('textbox', {
      name: w('message', '消息'),
      exact: true,
    });
    const button = (place, en, cn) =>
      place.getByRole('button', { name: w(en, cn), exact: true });
    const toggleOverview = page
      .locator('.ch-wb-modes > [data-mode="overview"]')
      .first();
    const focused = (locator) =>
      locator.evaluate((node) => node === document.activeElement);
    const until = async (check, what) => {
      const end = Date.now() + 8000;
      while (!(await check())) {
        if (Date.now() > end) throw Error(`timed out: ${what}`);
        await page.waitForTimeout(15);
      }
    };
    const picture = (name) =>
      page.screenshot({ path: `${output}/${name}-${theme}-${locale}.png` });
    const menuItem = async (en, cn) => {
      await button(row, 'goal actions', '目标操作').click();
      await page
        .getByRole('menuitem', { name: w(en, cn), exact: true })
        .click();
    };
    // A key held down: the first press, and then its repeats
    const hold = async (key) => {
      for (let press = 0; press < 8; press++) {
        await page.keyboard.down(key);
        await page.waitForTimeout(30);
      }
      await page.keyboard.up(key);
      await page.waitForTimeout(50);
    };
    // The fields of the form that are marked as wrong, each described by the words that say why
    const marked = () =>
      form.evaluate((node) =>
        [...node.querySelectorAll('textarea, input')]
          .filter((field) => {
            const why = field.getAttribute('aria-describedby');
            const said = why && document.getElementById(why);
            return (
              field.getAttribute('aria-invalid') === 'true' &&
              said?.getAttribute('role') === 'alert'
            );
          })
          .map((field) => field.type),
      );

    // Nothing to show: neither the card nor the row
    assert.equal(await card.count(), 0);
    assert.equal(await row.count(), 0);
    const queued = (n) =>
      page.evaluate((n) => {
        window.goalFixture.runtime.change((state) => {
          state.sessions[0].queue = Array.from({ length: n }, (_, index) => ({
            id: 'q' + index,
            kind: 'followup',
            text: 'queued message ' + index,
          }));
        });
      }, n);
    // A mode in full view leaves the conversation its message box alone, at the foot of the window,
    // with as many queued messages above it as there is room for
    const changes = page.getByRole('button', {
      name: w('changes panel', '改动 面板'),
      exact: true,
    });
    const fullView = page
      .getByRole('button', { name: w('full view', '完整视图'), exact: true })
      .first();
    await changes.click();
    await fullView.click();
    await queued(10);
    const messages = page.locator('.queue li');
    await messages.last().waitFor();
    assert.deepEqual(
      await page.locator('.composer-area').evaluate((area) => {
        const list = area.querySelector('.queue-list');
        return {
          below: Math.round(innerHeight - area.getBoundingClientRect().bottom),
          hidden: list.scrollHeight - list.clientHeight,
        };
      }),
      { below: 0, hidden: 0 },
    );
    await queued(0);
    await page.keyboard.press('Escape');
    await page.locator('.ch-wb.is-full').waitFor({ state: 'detached' });
    await changes.click();
    await fixture('set', {
      objective: OBJECTIVE,
      title: 'Fix the lost response',
      ms: 134_000,
    });
    await card.waitFor();
    // From now on there is one of the two in every state of the page, looked at after each change
    // to it and in each frame
    await page.evaluate(() => {
      window.places = new Set();
      const look = () => {
        const has = (selector) => !!document.querySelector(selector);
        window.places.add(
          [
            has('.overview-card[aria-labelledby="overview-goal"]') && 'card',
            has('.ch-goal--above') && 'row',
          ]
            .filter(Boolean)
            .join(' and ') || 'neither',
        );
      };
      new MutationObserver(look).observe(document.body, {
        childList: true,
        subtree: true,
      });
      const frame = () => {
        look();
        requestAnimationFrame(frame);
      };
      frame();
    });

    const oneOfTwo = async (...expected) => {
      const places = await page.evaluate(() => {
        const seen = [...window.places].sort();
        window.places.clear();
        return seen;
      });
      assert.deepEqual(places, expected);
    };

    // The card stands between the environment and the context
    assert.deepEqual(
      await page
        .locator('aside.overview .overview-card > h3')
        .evaluateAll((heads) => heads.slice(0, 3).map((head) => head.id)),
      ['overview-environment', 'overview-goal', 'overview-context'],
    );
    const summary = card.locator('.overview-summary');
    assert.match(
      await summary.innerText(),
      w(/^active · 2m 1\ds$/, /^执行中 · 2 分 1\d 秒$/),
    );
    assert.equal(await card.locator('.ch-goal-text').innerText(), OBJECTIVE);
    assert.deepEqual(
      await card.locator('.ch-goal button').allInnerTexts(),
      [w('pause', '暂停'), w('clear', '清除')],
      'the text of an active goal is not changed, so nothing offers to',
    );
    // The clock moves by itself, and nothing else in the window is drawn for it
    const drawn = await page.evaluate(
      () =>
        new Promise((done) => {
          const touched = new Set();
          let ticks = 0;
          const observer = new MutationObserver((rows) => {
            for (const { target } of rows)
              touched.add(
                target.parentElement?.closest('[data-testid]')?.dataset
                  .testid ?? target.nodeName,
              );
            if (++ticks < 2) return;
            observer.disconnect();
            done([...touched]);
          });
          observer.observe(document.getElementById('root'), {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          });
        }),
    );
    assert.deepEqual(drawn, ['goal-clock']);

    // A double click on pause sends it once, and does not press what takes its place
    // What the window says of it in the conversation (RuntimePort.appendNotice)
    const said = () =>
      page.evaluate(() =>
        window.goalFixture.runtime
          .getSnapshot()
          .sessions[0].messages.filter((one) => one.role === 'notice')
          .map((one) => one.text),
      );
    await fixture('hold');
    const pause = button(card, 'pause', '暂停');
    await pause.dblclick();
    assert.deepEqual(await sent(), ['pause']);
    assert.equal(await pause.getAttribute('aria-disabled'), 'true');
    assert.equal(await focused(pause), true);
    await fixture('release');
    const resume = button(card, 'resume', '继续');
    await resume.waitFor();
    assert.equal(await focused(resume), true, 'the keyboard stays on it');
    assert.equal(await resume.getAttribute('aria-disabled'), null);
    assert.deepEqual(await sent(), ['pause']);
    await until(async () => (await said()).length > 0, 'the notice');
    assert.deepEqual(await said(), ['goal paused'], 'said once');
    assert.equal(
      await page.locator('.toast').count(),
      0,
      'and not over the conversation as well',
    );
    await pause.waitFor({ state: 'detached' });
    assert.ok(
      (await card.innerText()).includes(w('you paused it', '已手动暂停')),
    );
    const stands = await summary.innerText();
    await page.waitForTimeout(1200);
    assert.equal(
      await summary.innerText(),
      stands,
      'a paused goal has no clock',
    );
    await page.keyboard.press('Enter');
    await pause.waitFor();
    assert.equal(await focused(pause), true);
    // Quick, but two presses: a second click that is no double one counts
    await pause.click();
    await resume.waitFor();
    assert.deepEqual(await sent(), ['pause', 'resume', 'pause']);

    // Edit in the card: esc takes it back, and what cannot be saved says why and keeps the words
    const edit = button(card, 'edit', '修改');
    await edit.click();
    assert.equal(await focused(text), true);
    assert.equal(await text.inputValue(), OBJECTIVE);
    assert.equal(await budget.count(), 0, 'a goal without a budget');
    await text.fill('something else');
    // The esc that drops what an input method is composing is that one's: the form stays, and
    // the window, where esc stops a turn, does not hear of it
    const turn = (state) =>
      page.evaluate((state) => {
        const { runtime } = window.goalFixture;
        if (state)
          runtime.change((all) => {
            all.sessions[0].state = state;
          });
        return runtime.getSnapshot().sessions[0].state;
      }, state);
    await turn('waiting');
    const keys = await page.context().newCDPSession(page);
    await keys.send('Input.imeSetComposition', {
      text: 'ni',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await keys.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 229,
    });
    await page.waitForTimeout(100);
    assert.equal(await turn(), 'waiting', 'the turn goes on');
    assert.equal(await form.count(), 1);
    await keys.send('Input.imeSetComposition', {
      text: '',
      selectionStart: 0,
      selectionEnd: 0,
    });
    await keys.detach();
    await hold('Escape');
    await form.waitFor({ state: 'detached' });
    assert.equal(
      await turn(),
      'waiting',
      'esc took back the edit alone, also when it is held',
    );
    await turn('idle');
    assert.equal(await focused(edit), true);
    await edit.click();
    assert.equal(await text.inputValue(), OBJECTIVE);
    const save = button(form, 'save', '保存');
    await text.fill('  ');
    await save.click();
    await form.getByRole('alert').waitFor();
    assert.equal(
      await form.getByRole('alert').innerText(),
      w('a goal cannot be empty', '目标不能为空'),
    );
    assert.deepEqual(await marked(), ['textarea']);
    const long = 'x'.repeat(8_001);
    await text.fill(long);
    assert.equal(await form.getByRole('alert').count(), 0);
    assert.deepEqual(await marked(), []);
    await save.click();
    await form.getByRole('alert').waitFor();
    assert.match(await form.getByRole('alert').innerText(), /8,000/);
    assert.equal(await text.inputValue(), long);
    assert.equal((await sent()).length, 3, 'nothing was sent');
    // A text that looks like an option or a command is text
    for (const words of [
      '--budget 5 is not an option here',
      '-- pause',
      'resume',
    ]) {
      await text.fill(words);
      await save.dblclick();
      await form.waitFor({ state: 'detached' });
      assert.equal((await sent()).at(-1), `edit -- ${words}`);
      const now = await fixture('goal');
      assert.equal(now.objective, words);
      assert.equal(now.status, 'paused');
      assert.equal(now.budget, undefined);
      await edit.click();
    }
    assert.equal((await sent()).length, 6);
    await save.click();
    await form.waitFor({ state: 'detached' });
    assert.equal((await sent()).length, 6, 'nothing changed, nothing sent');

    // A spent budget is raised before anything else
    const spent = {
      objective: OBJECTIVE,
      title: 'Fix the lost response',
      ms: 134_000,
      budget: 50_000,
      tokens: 60_000,
    };
    const reached = { by: 'budget', reason: 'token budget reached' };
    await fixture('set', spent, reached);
    const raise = button(card, 'raise budget…', '提高预算…');
    await raise.waitFor();
    assert.equal(await resume.count(), 0);
    assert.equal(
      (await card.innerText()).includes('60'),
      false,
      'no token figure',
    );
    await raise.click();
    assert.equal(await focused(budget), true);
    await budget.fill('55000');
    await page.keyboard.press('Enter');
    await form.getByRole('alert').waitFor();
    assert.equal((await sent()).at(-1), 'edit --budget 55000');
    assert.equal(await budget.inputValue(), '55000');
    assert.deepEqual(await marked(), ['number'], 'the text is fine');
    await budget.fill('0');
    await save.click();
    await form.getByRole('alert').waitFor();
    assert.deepEqual(await marked(), ['number']);
    assert.equal((await sent()).at(-1), 'edit --budget 55000');
    await budget.fill('90000');
    await picture('card-form');
    await save.click();
    await resume.waitFor();
    assert.equal((await sent()).at(-1), 'edit --budget 90000');
    assert.equal(await focused(resume), true);

    // A key that is held acts once, where it went down: its repeats press neither that button
    // again nor what takes its place, and write nothing in a form that opens
    const held = (await sent()).length;
    await hold('Enter');
    assert.deepEqual((await sent()).slice(held), ['resume']);
    await hold('Space');
    assert.deepEqual((await sent()).slice(held), ['resume', 'pause']);
    await edit.focus();
    await hold('Enter');
    assert.equal(await text.inputValue(), OBJECTIVE);
    await budget.fill('95000');
    await hold('Enter');
    await resume.waitFor();
    assert.equal(await focused(resume), true);
    assert.deepEqual(
      (await sent()).slice(held),
      ['resume', 'pause', 'edit --budget 95000'],
      'saving leaves the goal paused',
    );
    // In a text it goes on typing
    await edit.click();
    await hold('Enter');
    assert.equal(await text.inputValue(), OBJECTIVE + '\n'.repeat(8));
    await page.keyboard.press('Escape');
    await form.waitFor({ state: 'detached' });

    // A form goes to the other place with its words, its caret and the keyboard, and comes back
    await edit.click();
    await text.fill('words that are not saved yet');
    await text.evaluate((node) => node.setSelectionRange(6, 10));
    const carried = async (what) => {
      assert.equal(
        await text.inputValue(),
        'words that are not saved yet',
        what,
      );
      assert.equal(await focused(text), true, what);
      assert.deepEqual(
        await text.evaluate((node) => [node.selectionStart, node.selectionEnd]),
        [6, 10],
        what,
      );
    };
    await page.setViewportSize(NARROW);
    await row.waitFor();
    await carried('into the row');
    await picture('row-form');
    await page.setViewportSize(WIDE);
    await card.waitFor();
    await carried('back into the card');
    // So does a number that is being typed: the next digit goes on with it
    await budget.fill('950');
    await page.setViewportSize(NARROW);
    await row.waitFor();
    await page.keyboard.type('0');
    await page.setViewportSize(WIDE);
    await card.waitFor();
    await page.keyboard.type('0');
    assert.equal(await budget.inputValue(), '95000');
    // With the keyboard elsewhere the words go alone
    await toggleOverview.click();
    await row.waitFor();
    assert.equal(await text.inputValue(), 'words that are not saved yet');
    assert.equal(await focused(text), false);
    // They belong to the conversation: another one has none, and they are there again after it
    const sessions = await page.evaluate(() =>
      window.goalFixture.runtime.getSnapshot().sessions.map((one) => one.id),
    );
    const open = (id) =>
      page.evaluate((id) => {
        window.goalFixture.runtime.selectSession(id);
        location.hash = '/session/' + id;
      }, id);
    await oneOfTwo('card', 'row');
    await open(sessions[1]);
    await form.waitFor({ state: 'detached' });
    await open(sessions[0]);
    assert.equal(await text.inputValue(), 'words that are not saved yet');

    await page.evaluate(() => window.places.clear());

    // What happens to the goal elsewhere meanwhile is seen before anything is saved over it
    await fixture('patch', { objective: 'a text typed in the message box' });
    await form.getByText(/a text typed in the message box/).waitFor();
    assert.equal(await text.inputValue(), 'words that are not saved yet');
    await fixture('patch', { status: 'active', pause: undefined });
    await button(form, 'pause', '暂停').waitFor();
    assert.equal(await save.count(), 0, 'an active goal is not changed');
    const before = (await sent()).length;
    await button(form, 'pause', '暂停').click();
    await save.waitFor();
    await save.click();
    await form.waitFor({ state: 'detached' });
    assert.deepEqual((await sent()).slice(before), [
      'pause',
      'edit -- words that are not saved yet',
    ]);
    assert.deepEqual(
      await page.evaluate(() => {
        const { objective, budget } = window.goalFixture.commands.at(-1).goal;
        return { objective, budget };
      }),
      { objective: 'a text typed in the message box', budget: 95_000 },
      'it is meant for the goal that was seen',
    );
    // A field that was not typed in follows the goal, and a form nobody typed in closes with it
    await menuItem('edit', '修改');
    await page.getByRole('menu').waitFor({ state: 'detached' });
    await page.waitForTimeout(100);
    assert.equal(await focused(text), true, 'and not the menu that was closed');
    await fixture('patch', { objective: 'followed' });
    await until(
      async () => (await text.inputValue()) === 'followed',
      'the field follows',
    );
    await fixture('patch', { status: 'active', pause: undefined });
    await form.waitFor({ state: 'detached' });
    await fixture('set', { objective: OBJECTIVE }, reached);
    assert.equal(await form.count(), 0);
    // Replaced: the new goal shows, and the words stay beside it
    await menuItem('edit', '修改');
    await text.fill('kept words');
    await fixture('set', { objective: 'another goal' });
    await button(form, 'return edit to draft', '将编辑内容放回草稿').waitFor();
    assert.equal(await text.inputValue(), 'kept words');
    await button(row, 'pause goal', '暂停目标').waitFor();
    // Gone: only the words are left, and they go to the message box, not to the model
    await fixture('clear');
    await row.locator('.ch-goal-line').waitFor({ state: 'detached' });
    await picture('row-kept');
    await oneOfTwo('row');
    await button(form, 'return edit to draft', '将编辑内容放回草稿').click();
    await row.waitFor({ state: 'detached' });
    assert.equal(await composer.inputValue(), 'kept words');
    assert.equal(await focused(composer), true);

    // The row comes and goes: the message box keeps the keyboard, the draft and the caret, and
    // the conversation the place that is read
    const transcript = page.locator('.transcript');
    // A scroll in the frame in which the row leaves is taken for the window's own: again until it holds
    await until(
      () =>
        transcript.evaluate(async (node) => {
          node.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
          node.scrollTo({ top: node.scrollHeight / 2, behavior: 'instant' });
          for (let frame = 0; frame < 5; frame++)
            await new Promise(requestAnimationFrame);
          const { scrollHeight, scrollTop, clientHeight } = node;
          return scrollHeight - scrollTop - clientHeight > 100;
        }),
      'the middle of the conversation is read',
    );
    const reading = () =>
      transcript.evaluate((node) => {
        const top = node.getBoundingClientRect().top;
        const line = [...node.querySelectorAll('p')].find((one) =>
          one.textContent.endsWith('paragraph 30.'),
        );
        return Math.round(line.getBoundingClientRect().top - top);
      });
    // Where it stands once it has stood there for some frames: the window keeps the place after them
    let place = await reading();
    for (let same = 0; same < 10;) {
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const now = await reading();
      same = now === place ? same + 1 : 0;
      place = now;
    }
    await composer.evaluate((node) => node.setSelectionRange(2, 5));
    await fixture('set', {
      objective: OBJECTIVE,
      title: 'Fix the lost response',
    });
    await row.waitFor();
    await until(
      async () => Math.abs((await reading()) - place) <= 1,
      'the conversation keeps the place that is read',
    );
    assert.equal(await focused(composer), true);
    assert.deepEqual(
      await composer.evaluate((node) => [
        node.value,
        node.selectionStart,
        node.selectionEnd,
      ]),
      ['kept words', 2, 5],
    );

    // The row is directly above the message box, says the state, the time and the title, and holds
    // the whole text for a pointer and a screen reader
    const line = row.locator('.ch-goal-line');
    assert.equal(
      await row.evaluate((node) =>
        node.nextElementSibling.classList.contains('composer'),
      ),
      true,
    );
    assert.equal(await line.getAttribute('title'), OBJECTIVE);
    assert.ok((await line.ariaSnapshot()).includes(OBJECTIVE.slice(0, 40)));
    assert.equal(
      await line.locator('.ch-goal-title').innerText(),
      'Fix the lost response',
    );
    assert.match(await line.innerText(), w(/^goal active/, /^目标执行中/));
    const rowPause = button(row, 'pause goal', '暂停目标');
    const start = (await sent()).length;
    // Also once its tip is open, when a press acts before its click (IconButton)
    await rowPause.hover();
    await page.locator('.ch-tooltip').waitFor();
    await rowPause.dblclick();
    const rowResume = button(row, 'resume goal', '继续目标');
    await rowResume.waitFor();
    await page.waitForTimeout(100);
    assert.equal(await rowResume.count(), 1);
    assert.equal(await focused(rowResume), true);
    await page.keyboard.press('Enter');
    await rowPause.waitFor();
    await button(row, 'goal actions', '目标操作').click();
    assert.deepEqual(await page.getByRole('menuitem').allInnerTexts(), [
      w('clear', '清除'),
    ]);
    await picture('row-menu');
    await page.keyboard.press('Escape');
    // Held on the menu's button, a key opens the menu and does not choose from it
    for (const key of ['Enter', 'Space']) {
      await page.getByRole('menu').waitFor({ state: 'detached' });
      await button(row, 'goal actions', '目标操作').focus();
      await hold(key);
      await page.getByRole('menuitem').waitFor();
      await page.keyboard.press('Escape');
    }
    await page.getByRole('menu').waitFor({ state: 'detached' });
    // The runtime refuses: said as a refused command is, and the button works again
    await page.evaluate(() => {
      const { runtime } = window.goalFixture;
      const run = runtime.command;
      runtime.command = async () => {
        runtime.command = run;
        throw Error('session is not writable');
      };
    });
    await rowPause.click();
    await page.locator('.toast').getByText('session is not writable').waitFor();
    assert.equal(await rowPause.getAttribute('aria-disabled'), null);
    assert.match(await line.innerText(), w(/^goal active/, /^目标执行中/));
    await menuItem('clear', '清除');
    await row.waitFor({ state: 'detached' });
    assert.equal(await focused(composer), true, 'the keyboard is not lost');
    assert.deepEqual((await sent()).slice(start), ['pause', 'resume', 'clear']);

    // Loops alone: no mark, no buttons; in the card their prompts, one line each
    const next = Date.now() + 3_600_000;
    const loops = [
      { id: 'one', prompt: 'check the deploy', next: next + 60_000 },
      { id: 'two', prompt: 'look at the queue', next },
    ];
    await fixture('loops', loops);
    await row.waitFor();
    await page.evaluate(() => window.places.clear());
    const at = new Date(next).toTimeString().slice(0, 5);
    const words = w('2 loops · next ', '2 个循环 · 下次 ');
    assert.ok(
      (await line.innerText()).startsWith(words),
      await line.innerText(),
    );
    assert.ok((await line.innerText()).endsWith(at));
    assert.equal(await row.getByRole('button').count(), 0);
    await picture('row-loops');
    // The loop's time comes: it is said without a word from the runtime
    await fixture('loops', [{ ...loops[0], next: Date.now() + 1_500 }]);
    await line.getByText(w('due now', '已到执行时间')).waitFor();
    await fixture('loops', loops);
    await toggleOverview.click();
    await card.waitFor();
    assert.equal(
      await card.locator('h3 button > span').first().innerText(),
      w('loops', '循环'),
    );
    assert.ok((await summary.innerText()).startsWith(words));
    assert.deepEqual(
      await card.locator('.ch-goal .ch-overview-name').allInnerTexts(),
      loops.map((loop) => loop.prompt),
    );
    assert.equal(await card.locator('.ch-goal button').count(), 0);
    // With a goal their line is under it; folded, the head still says how it stands
    await fixture(
      'set',
      { objective: 'port the parser '.repeat(60), ms: 5_000 },
      {
        by: 'error',
        reason: 'request failed: ' + 'insufficient quota '.repeat(30),
      },
    );
    await card.locator('.ch-goal > .ch-overview-row').waitFor();
    assert.ok(
      (
        await card.locator('.ch-goal > .ch-overview-row').innerText()
      ).startsWith(words),
    );
    const more = button(card, 'show more', '显示更多');
    assert.equal(await more.count(), 2, 'a long text and a long reason');
    const goalText = card.locator('.ch-goal-text');
    const short = (await goalText.boundingBox()).height;
    await more.first().click();
    assert.ok((await goalText.boundingBox()).height > short * 2);
    await picture('card-long');
    await button(card, 'show less', '收起').click();
    assert.equal((await goalText.boundingBox()).height, short);
    const head = card.locator('h3 button');
    await head.click();
    assert.equal(await card.locator('.ch-goal').count(), 0);
    assert.match(
      await summary.innerText(),
      w(/^paused · 5s$/, /^已暂停 · 5 秒$/),
    );
    await head.click();

    // A narrow window: the row, or the card while the overview lies over the conversation
    await page.setViewportSize(NARROW);
    await row.waitFor();
    await picture('row-narrow');
    // The queued messages have little room above it. Each is in reach, and so is what removes
    // them all, also while the form is open
    const inReach = (locator) =>
      locator.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(left + width / 2, top + height / 2),
        );
      });
    await queued(10);
    for (const opened of ['the row', 'its form']) {
      if (opened === 'its form') await menuItem('edit', '修改');
      await messages.first().hover();
      await page.mouse.wheel(0, 2_000);
      await until(() => inReach(messages.last()), 'the last message');
      assert.equal(
        await inReach(button(page.locator('.queue'), 'clear all', '全部清除')),
        true,
        opened,
      );
      await picture(opened === 'the row' ? 'row-queue' : 'row-form-queue');
      await page.mouse.wheel(0, -2_000);
      await until(() => inReach(messages.first()), 'the first message');
    }
    // With an error to say, or with what changed meanwhile, the form still shows its error and its
    // buttons whole: the messages make room, and one of them and what removes them all stay
    const outOfSight = () =>
      form.evaluate((node) =>
        [...node.querySelectorAll('.ch-actions button, [role="alert"]')]
          .filter((part) => {
            const { top, bottom } = part.getBoundingClientRect();
            if (bottom > innerHeight) return true;
            for (let up = part.parentElement; up; up = up.parentElement) {
              const round = up.getBoundingClientRect();
              if (
                getComputedStyle(up).overflowY !== 'visible' &&
                (top < round.top - 0.5 || bottom > round.bottom + 0.5)
              )
                return true;
            }
            return false;
          })
          .map((part) => part.textContent),
      );
    const clearAll = button(page.locator('.queue'), 'clear all', '全部清除');
    for (const says of ['alert', 'status']) {
      if (says === 'alert') {
        await text.fill(' ');
        await save.click();
      } else {
        await text.fill('words typed meanwhile');
        await fixture('patch', {
          objective: 'the goal as it is now '.repeat(30),
          budget: 80_000,
        });
      }
      await form.getByRole(says).waitFor();
      assert.deepEqual(await outOfSight(), [], says);
      assert.equal(await inReach(messages.first()), true, says);
      assert.equal(await inReach(clearAll), true, says);
      await picture(`row-form-queue-${says}`);
    }
    await page.keyboard.press('Escape');
    await form.waitFor({ state: 'detached' });
    await queued(0);
    await toggleOverview.click();
    await card.waitFor();
    assert.equal(await row.count(), 0);
    await page.waitForTimeout(400);
    await picture('card-narrow');
    await button(card, 'clear', '清除').click();
    await card.locator('.ch-goal-about').waitFor({ state: 'detached' });
    assert.equal(
      await page.evaluate(
        () => !!document.activeElement.closest('.ch-wb-drawer'),
      ),
      true,
      'the keyboard stays with what lies over the conversation',
    );
    await page.keyboard.press('Escape');
    await row.waitFor();

    // A mode in full view keeps the message box and has no overview: the row is there
    await page.setViewportSize(WIDE);
    await card.waitFor();
    await fixture('set', { objective: OBJECTIVE });
    await changes.click();
    await fullView.click();
    await row.waitFor();
    assert.equal(await card.count(), 0);
    await rowPause.click();
    await menuItem('edit', '修改');
    // In the smallest window, with a budget to fill in, a request that waits and queued messages,
    // the form has its buttons and the message box still has the line under it
    await page.setViewportSize({ width: 1200, height: 560 });
    await fixture('patch', { budget: 50_000 });
    await budget.waitFor();
    await queued(10);
    const asked = (on) =>
      page.evaluate((on) => {
        window.goalFixture.runtime.change((state) => {
          state.interactions = on
            ? [
                {
                  id: 'asked',
                  sessionId: state.sessions[0].id,
                  kind: 'question',
                  title: 'Which one?',
                  choices: ['one', 'two'],
                  status: 'pending',
                  revision: 1,
                },
              ]
            : [];
        });
      }, on);
    await asked(true);
    await page.locator('.ch-composer-pending').waitFor();
    assert.deepEqual(await outOfSight(), []);
    assert.equal(
      await page
        .locator('.composer-footbar')
        .evaluate((node) => node.getBoundingClientRect().bottom <= innerHeight),
      true,
      'the line under the message box is in the window',
    );
    await picture('row-form-full-view');
    await asked(false);
    await queued(0);
    await page.setViewportSize(WIDE);
    await text.focus();
    await page.keyboard.press('Escape');
    await form.waitFor({ state: 'detached' });
    assert.equal(
      await row.count(),
      1,
      'esc took back the edit and not the full view with it',
    );
    await page.keyboard.press('Escape');
    await card.waitFor();

    // The narrowest conversation, the largest text and the longest words: the state, the time and
    // the buttons stay, inside the row's frame
    const textSize = (size) =>
      page.evaluate((size) => {
        window.goalFixture.runtime.change((state) => {
          state.settings.textSize = size;
        });
      }, size);
    await textSize('larger');
    await page.setViewportSize({ width: 1050, height: 800 });
    await page
      .getByRole('separator', { name: w('resize drawer', '调整抽屉宽度') })
      .press('End');
    await fixture('set', { ...spent, ms: (123 * 60 + 59) * 60_000 }, reached);
    await button(row, 'raise budget…', '提高预算…').waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(
      await line.evaluate((node) => {
        const frame = node.getBoundingClientRect();
        return {
          width: Math.round(frame.width),
          outside: [...node.children]
            .filter((one) => one.getBoundingClientRect().right > frame.right)
            .map((one) => one.textContent || one.getAttribute('aria-label')),
        };
      }),
      { width: 364, outside: [] },
    );
    await picture('row-narrowest');
    await textSize('default');
    await page
      .getByRole('separator', { name: w('resize drawer', '调整抽屉宽度') })
      .press('Home');
    await page.setViewportSize(WIDE);
    await card.waitFor();
    await fixture(
      'set',
      { objective: OBJECTIVE },
      { by: 'user', reason: 'you paused it' },
    );

    // Shift+Tab goes back to the button before. In the message box, and where no control has the
    // keyboard, it is the next approval mode
    const mode = () =>
      page.evaluate(() => {
        const { sessions, activeSessionId } =
          window.goalFixture.runtime.getSnapshot();
        return sessions.find((one) => one.id === activeSessionId).mode;
      });
    const changed = async (from, where) => {
      await until(async () => (await mode()) !== from, where);
      return mode();
    };
    await button(card, 'clear', '清除').focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button(card, 'edit', '修改')));
    const atFirst = await mode();
    await composer.press('Shift+Tab');
    const second = await changed(
      atFirst,
      'the mode changes in the message box',
    );
    await button(card, 'clear', '清除').focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button(card, 'edit', '修改')));
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await mode(), second, 'a button only moves the keyboard');
    await page.keyboard.press('Shift+Tab');
    await changed(second, 'the mode changes with nothing focused');

    // Esc stops the goal's work. An Esc that closes something does that alone, also while a turn
    // runs, and while the goal waits for a background job there is nothing to stop
    await fixture('set', { objective: OBJECTIVE });
    const jobs = page.locator('.ch-wb-modes > [data-mode="jobs"]').first();
    const pressed = (on) =>
      jobs.getAttribute('aria-pressed').then((v) => v === String(on));
    const stopsBefore = await fixture('stops');
    const stopped = async (times, what) => {
      await page.waitForTimeout(60);
      assert.equal((await fixture('stops')) - stopsBefore, times, what);
    };
    const find = page.locator('.find-bar input');
    const openFind = async () => {
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('ControlOrMeta+f');
      await find.waitFor();
    };
    for (const state of ['idle', 'waiting']) {
      await fixture('state', state, state === 'idle' ? ['j1 sleep 60'] : null);
      await jobs.click();
      await until(() => pressed(true), 'the panel is open');
      await page
        .locator('.work-drawer')
        .evaluate((node) => node.closest('[tabindex="-1"]').focus());
      await page.keyboard.press('Escape');
      await until(() => pressed(false), 'Esc closes the panel');
      await stopped(0, state + ': closing a panel stops nothing');
      await openFind();
      await page.keyboard.press('Escape');
      await find.waitFor({ state: 'detached' });
      await stopped(0, state + ': closing find stops nothing');
      await composer.fill('/go');
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('option').first().waitFor({ state: 'detached' });
      await stopped(0, state + ': closing the list stops nothing');
      // An input method takes Esc to drop what it was composing, also with a panel open
      await jobs.click();
      await until(() => pressed(true), 'the panel is open');
      await composer.focus();
      await composer.evaluate((node) =>
        node.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            keyCode: 229,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await stopped(0, state + ': an input method keeps its Esc');
      assert.ok(await pressed(true), 'and the panel stays open');
      await jobs.click();
      if (state === 'waiting') break;
      await composer.fill('a draft');
      await page.keyboard.press('Escape');
      assert.equal(await composer.inputValue(), '');
      await stopped(0, 'clearing a draft stops nothing');
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('Escape');
      await stopped(0, 'there is no turn to stop');
      await page.setViewportSize(NARROW);
      await toggleOverview.click();
      await card.waitFor();
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
      await stopped(0, 'closing the overview stops nothing');
      await page.setViewportSize(WIDE);
      await card.waitFor();
    }
    // With nothing left to close it stops the turn, from the message box and from anywhere else
    await composer.fill('');
    await composer.press('Escape');
    await stopped(1, 'Esc in the message box stops the turn, once');
    await fixture('state', 'waiting');
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Escape');
    await stopped(2, 'and so does Esc in the conversation');
    // Between two turns, as during a review, the goal is at work without a turn: a draft goes first
    await fixture('state', 'idle');
    await composer.fill('a draft');
    await composer.press('Escape');
    assert.equal(await composer.inputValue(), '');
    await stopped(2, 'the draft is cleared');
    await composer.press('Escape');
    await stopped(3, 'then the review is stopped');
    await fixture('state', 'idle');
    await fixture(
      'set',
      { objective: OBJECTIVE },
      { by: 'user', reason: 'you paused it' },
    );

    // An archived conversation has no message box and is only read
    await page.evaluate(() =>
      window.goalFixture.runtime.change((state) => {
        state.sessions[0].archivedAt = new Date().toISOString();
      }),
    );
    await button(card, 'resume', '继续').waitFor({ state: 'detached' });
    assert.equal(await card.locator('.ch-goal button').count(), 0);
    await changes.click();
    await toggleOverview.click();
    await row.waitFor();
    assert.equal(await composer.count(), 0);
    assert.equal(await row.getByRole('button').count(), 0);
    await picture('row-archived');

    await oneOfTwo('card', 'row');
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
console.log('goal card and row: ok');
