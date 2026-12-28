import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import { MENU_PARTS } from 'circle-design/components/dropdown-menu';
import { USAGE_PARTS } from 'circle-design/components/plan-usage';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const usageRow = sel(USAGE_PARTS.row);
const wbModes = sel(WB_PARTS.modes);
const wbOverview = sel(WB_PARTS.overview);

// How much of a plan is used, in the overview's card: its states, folded and unfolded, and /usage,
// which opens the overview on it. Then the connection form of a provider that asks for a key alone,
// and the picker that shows its models by name.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-plan-usage-')));
await mkdir(output, { recursive: true });
const at = (day, hour, minute = 0) => {
  const time = new Date();
  time.setDate(time.getDate() + day);
  time.setHours(hour, minute, 0, 0);
  return time.toISOString();
};
const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const read = (percents, more = {}) => ({
  state: 'read',
  plan: 'OpenCode Go',
  readAt: ago(3600),
  limits: ['rolling', 'weekly', 'monthly'].map((kind, index) => ({
    kind,
    status: percents[index] >= 100 ? 'rate-limited' : 'ok',
    percent: percents[index],
    resetsAt: [at(0, 23, 25), at(2, 9), at(20, 18, 20)][index],
    reached: percents[index] >= 100,
  })),
  ...more,
});
/** How often the window has asked for the usage. */
const count = (page) =>
  page.evaluate(() => window.planFixture.commands('plan-usage').length);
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
    ['en', 'dark'],
    ['zh-CN', 'light'],
    ['zh-CN', 'dark'],
  ]) {
    const w = (en, zh) => (language === 'zh-CN' ? zh : en);
    const open = async (width = 1400, more = '') => {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.goto(
        `${server.resolvedUrls.local[0]}test/plan-usage-ui.html?language=${language}&theme=${theme}${more}`,
      );
      await page.locator('.composer textarea').waitFor();
      return { page, errors };
    };
    const parts = (page) => {
      const card = page.locator('section[aria-labelledby="overview-usage"]');
      return {
        card,
        head: card.locator('h3 button'),
        rows: card.locator(usageRow),
        summary: card.locator('.overview-summary'),
        context: page.locator('section[aria-labelledby="overview-context"]'),
        say: async (text) => {
          await page.locator('.composer textarea').fill(text);
          await page.keyboard.press('Enter');
        },
        asked: () => count(page),
        isAsked: async (times) => {
          for (
            let tries = 0;
            tries < 40 && (await count(page)) < times;
            tries++
          )
            await page.waitForTimeout(50);
          assert.equal(await count(page), times);
        },
        usage: (view) =>
          page.evaluate((view) => window.planFixture.usage(view), view),
        shot: async (locator, name) => {
          // The bar grows to its value: the picture is of it at rest
          await page.waitForFunction(() =>
            document
              .getAnimations()
              .every(
                (one) =>
                  one.playState === 'finished' ||
                  one.effect?.getComputedTiming().endTime === Infinity,
              ),
          );
          await locator.screenshot({
            path: join(output, `${name}-${language}-${theme}.png`),
          });
        },
      };
    };

    {
      const { page, errors } = await open();
      const {
        card,
        head,
        rows,
        summary,
        context,
        say,
        asked,
        isAsked,
        usage,
        shot,
      } = parts(page);
      // Asked for when the overview opens; a connection without a plan has no card
      await page.waitForFunction(
        () => window.planFixture.commands('plan-usage').length === 1,
      );
      assert.equal(await card.count(), 0);
      await usage({ state: 'elsewhere', plan: 'ChatGPT', url: 'https://x.y' });
      assert.equal(await card.count(), 0);

      await usage(read([11, 4, 2]));
      await card.waitFor();
      assert.deepEqual(
        await page
          .locator('.overview-card')
          .evaluateAll((cards) =>
            cards.map((one) => one.getAttribute('aria-labelledby')).slice(0, 4),
          ),
        [
          'overview-environment',
          'overview-context',
          'overview-usage',
          'overview-progress',
        ],
      );
      assert.equal(await head.getAttribute('aria-expanded'), 'true');
      assert.equal(await summary.innerText(), 'OpenCode Go');
      assert.deepEqual(
        await rows.locator(sel(USAGE_PARTS.name)).allInnerTexts(),
        w(['5 hours', 'week', 'month'], ['5 小时', '每周', '每月']),
      );
      assert.equal(
        await rows.first().locator(sel(USAGE_PARTS.reset)).innerText(),
        w('resets 23:25', '23:25 重置'),
      );
      await shot(page.locator('aside.overview'), 'overview');
      await shot(card, 'card');

      const states = () =>
        rows.evaluateAll((all) => all.map((row) => row.dataset.state ?? ''));
      await usage(read([34, 84, 41]));
      assert.deepEqual(await states(), ['', 'near', '']);
      await shot(card, 'near');
      await head.click();
      assert.equal(await rows.count(), 0);
      assert.equal(await summary.innerText(), w('week 84%', '每周 84%'));
      await shot(card, 'folded');
      await usage(read([100, 52, 26]));
      assert.equal(
        await summary.innerText(),
        w('5 hours used up', '5 小时已用完'),
      );
      await shot(card, 'folded-over');

      // /usage unfolds it again, brings it into view and asks for newer numbers
      const typed = await asked();
      await say('/usage');
      await rows.first().waitFor();
      assert.deepEqual(await states(), ['over', '', '']);
      await isAsked(typed + 1);
      await shot(card, 'over');
      // A month is longer than a timer can be
      const month = read([100, 52, 26], { readAt: ago(120) });
      month.limits.splice(0, 2);
      month.limits[0].resetsAt = at(30, 9);
      await usage(month);
      await page.waitForTimeout(900);
      assert.equal(await asked(), typed + 1);
      await usage(
        read([34, 52, 26], { readAt: at(0, 0, 2), problem: 'http 503' }),
      );
      assert.equal(
        await card.locator(sel(USAGE_PARTS.note)).innerText(),
        w(
          'as of 00:02; nothing newer could be read',
          '00:02 读取，之后没有读到新的',
        ),
      );
      await shot(card, 'stale');
      await usage({
        state: 'unavailable',
        plan: 'OpenCode Go',
        problem: 'http 503',
      });
      await card.getByText(w('unavailable', '暂不可用')).waitFor();
      assert.equal(await card.getByRole('button').count(), 0);
      assert.equal(await card.locator('.overview-body').count(), 0);
      await shot(card, 'unavailable');

      // The overview was put away: /usage opens it
      const button = page.locator(`${wbModes} > [data-mode="overview"]`);
      await usage(read([11, 4, 2]));
      await button.first().click();
      await page.locator('aside.overview').waitFor({ state: 'detached' });
      await say('/usage');
      await rows.first().waitFor();

      // Another connection: nothing is known, so it is asked for again. Its plan says nothing of its
      // usage, and /usage unfolds what there is: the context
      const before = await asked();
      await page.evaluate(() => window.planFixture.ask({ state: 'none' }));
      await page.waitForFunction(
        (count) => window.planFixture.commands('plan-usage').length > count,
        before,
      );
      await card.waitFor({ state: 'detached' });
      const contextHead = context.locator('h3 button');
      assert.equal(await contextHead.getAttribute('aria-expanded'), 'false');
      // It is not asked for again, neither for that nor after a turn
      const none = await asked();
      const pass = (seconds) => page.clock.runFor(seconds * 1000);
      await page.clock.install();
      await say('/usage');
      await context.locator('.overview-body').waitFor();
      const busy = (...places) =>
        page.evaluate((places) => window.planFixture.busy(places), places);
      await busy(0);
      await busy();
      await pass(61);
      assert.equal(await asked(), none);

      // The plan's connection is back, with the numbers of before: they are asked for at once. No limit
      // of it starts again in the hours that pass from here on
      const now = () => page.evaluate(() => Date.now());
      const lasting = (percents, more) => {
        const view = read(percents, more);
        for (const limit of view.limits) limit.resetsAt = at(2, 9);
        return view;
      };
      await usage(lasting([11, 4, 2]));
      await isAsked(none + 1);

      // A turn that has ended: asked once more, also where another conversation's begins as it ends
      const turn = await asked();
      await busy(0);
      await busy(1);
      await pass(30);
      assert.equal(
        await asked(),
        turn,
        'a minute after the last one, not before',
      );
      await pass(31);
      assert.equal(await asked(), turn + 1);
      // Turns that follow each other without a pause put no reading off
      for (let turns = 0; turns < 9; turns++) {
        await busy();
        await busy(0);
        await pass(15);
      }
      assert.equal(await asked(), turn + 3);
      await busy();
      await pass(61);
      assert.equal(await asked(), turn + 4);

      // The overview was put away while a turn ended: what it opens with is a minute old at most
      const newer = (view) =>
        page.evaluate((view) => window.planFixture.answer(view), view);
      await usage(
        lasting([11, 4, 2], { readAt: new Date(await now()).toISOString() }),
      );
      await button.first().click();
      await page.locator('aside.overview').waitFor({ state: 'detached' });
      await busy(0);
      await busy();
      await newer(lasting([95, 4, 2]));
      await button.first().click();
      const first = rows.first().locator(sel(USAGE_PARTS.pct));
      assert.equal(await first.innerText(), '11%');
      await pass(30);
      assert.equal(await asked(), turn + 4);
      await pass(31);
      await isAsked(turn + 5);
      await first.getByText('95%').waitFor();

      // A limit starts again while the computer sleeps, which a timer does not notice
      const over = lasting([100, 52, 26], {
        readAt: new Date(await now()).toISOString(),
      });
      over.limits[0].resetsAt = new Date(
        (await now()) + 2 * 3_600_000,
      ).toISOString();
      await usage(over);
      await newer(lasting([0, 52, 26]));
      await pass(600);
      assert.equal(await asked(), turn + 5);
      await first.getByText(w('used up', '已用完')).waitFor();
      await page.clock.setSystemTime((await now()) + 3 * 3_600_000);
      await pass(61);
      await isAsked(turn + 6);
      await first.getByText('0%', { exact: true }).waitFor();
      await pass(600);
      assert.equal(await asked(), turn + 6, 'once for a reset');

      // The menu of commands has a line on it
      await page.locator('.composer textarea').fill('/usa');
      await page
        .getByText(w('Show how much of the plan is used', '查看套餐用量'))
        .first()
        .waitFor();
      assert.deepEqual(errors, []);
      await page.close();
    }

    // A narrow window lays the overview over the conversation, as its button does
    {
      const { page, errors } = await open(900);
      const { rows, say, usage } = parts(page);
      await usage(read([11, 4, 2]));
      assert.equal(await page.locator('aside.overview').count(), 0);
      await say('/usage');
      await rows.first().waitFor();
      assert.equal(await page.locator(`${wbOverview}.is-over`).count(), 1);
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Chosen on the help page over the home page, /usage goes to the conversation and shows it there, also
    // where a narrow window had laid the overview over that before
    for (const width of [1400, 900]) {
      const { page, errors } = await open(width);
      const { rows, say, usage } = parts(page);
      await usage(read([11, 4, 2]));
      await say('/usage');
      await rows.first().waitFor();
      for (const route of ['/home', '/page/help'])
        await page.evaluate((route) => {
          location.hash = route;
        }, route);
      await page
        .locator('.command-table')
        .getByRole('button', { name: /^\/usage/ })
        .click();
      await page.waitForFunction(() => location.hash.startsWith('#/session/'));
      await rows.first().waitFor();
      assert.deepEqual(errors, []);
      await page.close();
    }

    // The connection form: a key and where it is made, then the models by name
    {
      const { page, errors } = await open(1400, '&connection=endpoint');
      const { say, shot } = parts(page);
      await say('/login');
      const dialog = page.getByRole('dialog', {
        name: w('connection', '连接'),
        exact: true,
      });
      const provider = dialog.getByLabel(w('provider', '提供商'), {
        exact: true,
      });
      // More providers than their list shows: the wheel scrolls it, which the dialog once kept
      // from it along with the page behind, and the last one is chosen with the pointer alone
      await provider.click();
      const options = provider.locator('option');
      const third = await options.nth(2).boundingBox();
      const height = await page.evaluate(() => innerHeight);
      assert.ok((await options.last().boundingBox()).y > height);
      await page.mouse.move(third.x + 20, third.y + third.height / 2);
      for (let turn = 0; turn < 12; turn++) await page.mouse.wheel(0, 120);
      await page.waitForFunction(
        ([select, height]) =>
          select.options[select.options.length - 1].getBoundingClientRect()
            .bottom < height,
        [await provider.elementHandle(), height],
      );
      await options.last().click();
      assert.equal(
        await provider.evaluate((select) => select.selectedIndex),
        (await options.count()) - 1,
      );
      await provider.selectOption('opencode-go');
      assert.equal(
        await dialog.locator('input[type="url"]').inputValue(),
        'https://opencode.ai/inference/go',
      );
      // The address looks like one that can be clicked, beside the key as in the notice of a refusal
      const keyPage = (within) =>
        within.getByRole('link', {
          name: 'https://opencode.ai/console',
          exact: true,
        });
      const looksLikeLink = async (link) => {
        const [own, around, line] = await link.evaluate((one) => [
          getComputedStyle(one).color,
          getComputedStyle(one.parentElement).color,
          getComputedStyle(one).textDecorationLine,
        ]);
        assert.notEqual(own, around);
        assert.equal(line, 'underline');
      };
      await looksLikeLink(keyPage(dialog));
      await keyPage(dialog).click();
      assert.deepEqual(await page.evaluate(() => window.planFixture.opened), [
        'https://opencode.ai/console',
      ]);
      await dialog.locator('input[type="password"]').fill('oc_sk_stand-in');
      await shot(dialog, 'form');
      const next = dialog.locator('button[type="submit"]');
      await page.evaluate(() =>
        window.planFixture.refuse(
          'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.',
        ),
      );
      await next.click();
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.equal(
        await alert.innerText(),
        w(
          'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.',
          'OpenCode 不接受这个密钥。请在 https://opencode.ai/console 的 API keys 页创建一个。',
        ),
      );
      await looksLikeLink(keyPage(alert));
      await shot(dialog, 'form-refused');
      await page.evaluate(() => window.planFixture.refuse());
      await next.click();
      const choices = dialog.getByRole('option');
      await choices.first().waitFor();
      assert.deepEqual(await choices.allInnerTexts(), [
        'GLM-5.4\nglm-5.4',
        `MiniMax M4\nminimax-m4\n${w('beta', '测试版')}`,
        'Kimi K3.2 Flash\nkimi-k3.2-flash',
        `Beam Contributor\nbeam-contributor\n${w('trains on what it is sent · not in every region', '会用收到的内容训练 · 部分地区不可用')}`,
      ]);
      assert.equal(await choices.first().getAttribute('aria-selected'), 'true');
      await shot(dialog, 'form-models');
      const search = dialog.getByRole('combobox');
      for (const words of ['kimi flash', 'K3.2 FLASH', 'kimi-k3']) {
        await search.fill(words);
        assert.match(await choices.first().innerText(), /^Kimi K3\.2 Flash/);
      }
      // An id the list does not have is tried and refused, and the form stays
      await search.fill('glm-6');
      assert.equal(await choices.count(), 1);
      await next.click();
      await alert.waitFor();
      assert.equal(
        await alert.innerText(),
        w(
          "glm-6 is not in OpenCode Go's model list · /models lists what it offers",
          'OpenCode Go 的模型列表中没有 glm-6 · 可用的模型见 /models',
        ),
      );
      await dialog
        .getByRole('button', { name: w('back', '返回'), exact: true })
        .click();
      // Its address typed as a custom endpoint is its own again, and nothing is asked for twice. The
      // service does not list its models now: the form says from when the ones it shows are
      await provider.selectOption('custom');
      await dialog
        .locator('input[type="url"]')
        .fill('https://opencode.ai/inference/go');
      await dialog.locator('input[type="password"]').fill('oc_sk_stand-in');
      await page.evaluate(() =>
        window.planFixture.keep(
          'the list of 2026-12-26 19:02 · OpenCode did not list its models (http 503).',
        ),
      );
      await next.click();
      await choices.first().waitFor();
      assert.equal(
        await dialog.getByRole('status').innerText(),
        w(
          'Not refreshed: the list of 2026-12-26 19:02 · OpenCode did not list its models (http 503).',
          '未刷新：2026-12-26 19:02 的列表 · OpenCode 没有列出模型（http 503）。',
        ),
      );
      await shot(dialog, 'form-kept');
      await dialog
        .getByRole('button', { name: w('back', '返回'), exact: true })
        .click();
      assert.equal(await provider.inputValue(), 'opencode-go');
      await page.evaluate(() => window.planFixture.keep());
      await next.click();
      await choices.first().waitFor();
      assert.equal(await dialog.getByRole('status').count(), 0);
      await search.fill('minimax');
      await next.click();
      await dialog.waitFor({ state: 'detached' });
      const saved = await page.evaluate(() =>
        window.planFixture.commands('configure').map(({ payload }) => payload),
      );
      assert.deepEqual(saved.at(-1), {
        endpoint: 'https://opencode.ai/inference/go',
        protocol: 'opencode',
        provider: 'opencode-go',
        model: 'minimax-m4',
        apiKey: 'oc_sk_stand-in',
      });
      assert.deepEqual(errors, []);
      await page.close();
    }

    // A saved plan: the form comes back to it, and the picker has names, ids and notes
    {
      const { page, errors } = await open();
      const { say, usage, shot } = parts(page);
      await usage(read([11, 84, 2]));
      await page
        .getByRole('button', { name: w('model', '模型'), exact: true })
        .click();
      const menu = page.getByRole('menu');
      const items = menu.getByRole('menuitem');
      assert.equal(await items.first().innerText(), 'GLM-5.4\nglm-5.4');
      assert.match(
        await items.nth(3).innerText(),
        w(/trains on what it is sent/, /会用收到的内容训练/),
      );
      await shot(menu, 'picker');
      await page.keyboard.press('Escape');
      // alt+m brings nobody to a model that trains on what it is sent
      await page.locator('.composer textarea').focus();
      for (const id of ['minimax-m4', 'kimi-k3.2-flash', 'glm-5.4']) {
        await page.keyboard.press('Alt+m');
        await page.waitForFunction(
          (id) => window.planFixture.model() === id,
          id,
        );
      }
      await say('/login');
      const dialog = page.getByRole('dialog', {
        name: w('connection', '连接'),
        exact: true,
      });
      assert.equal(
        await dialog
          .getByLabel(w('provider', '提供商'), { exact: true })
          .inputValue(),
        'opencode-go',
      );
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await say('/models');
      const settings = page.getByRole('dialog');
      await settings.locator(usageRow).first().waitFor();
      assert.equal(
        await settings.getByText(w('input price', '输入价格')).count(),
        0,
        'a plan has no price per call',
      );
      await shot(settings, 'models-page');
      // Found by the words of its name, its id and its provider, in any case and order
      const find = settings.getByLabel(w('search models', '搜索模型'), {
        exact: true,
      });
      const found = settings.locator('.model-row');
      for (const words of ['kimi k3.2 flash', 'FLASH opencode']) {
        await find.fill(words);
        assert.equal(await found.count(), 1, words);
        assert.match(await found.innerText(), /^Kimi K3\.2 Flash/);
      }
      await find.fill('');
      // Its box is unchecked, and leaving another model out does not bring it in: a person checks it
      const boxes = settings.locator('.model-row input[type="checkbox"]');
      const checked = () =>
        boxes.evaluateAll((all) => all.map((box) => box.checked));
      const chosen = () =>
        page.evaluate(
          () =>
            window.planFixture.commands('save-settings').at(-1).payload.settings
              .enabledModels,
        );
      assert.deepEqual(await checked(), [true, true, true, false]);
      await boxes.first().click();
      await page.waitForFunction(
        () => window.planFixture.commands('save-settings').length === 1,
      );
      assert.deepEqual(await chosen(), ['minimax-m4', 'kimi-k3.2-flash']);
      await boxes.nth(3).click();
      await page.waitForFunction(
        () => window.planFixture.commands('save-settings').length === 2,
      );
      assert.deepEqual(await chosen(), [
        'minimax-m4',
        'kimi-k3.2-flash',
        'beam-contributor',
      ]);
      assert.deepEqual(await checked(), [false, true, true, true]);
      await settings.locator(usageRow).first().scrollIntoViewIfNeeded();
      await shot(settings, 'models-page-usage');
      assert.deepEqual(errors, []);
      await page.close();
    }
    // A very long id gives way to the name and the note, in a narrow window too
    for (const width of [1400, 420]) {
      const { page, errors } = await open(width, '&long=1');
      await page
        .getByRole('button', { name: w('model', '模型'), exact: true })
        .click();
      const menu = page.getByRole('menu');
      const long = menu.getByRole('menuitem').nth(4);
      await parts(page).shot(menu, `picker-long-${width}`);
      const cut = (part) =>
        long.locator(part).evaluate((one) => one.scrollWidth > one.clientWidth);
      assert.equal(
        await cut(sel(MENU_PARTS.label)),
        false,
        'the name is whole',
      );
      assert.equal(await cut(sel(MENU_PARTS.desc)), false, 'the note is whole');
      assert.equal(await cut(sel(MENU_PARTS.meta)), true, 'the id is cut');
      const { width: left } = await long
        .locator(sel(MENU_PARTS.meta))
        .boundingBox();
      assert.ok(left > 60, `${left} px of the id are left`);
      assert.equal(
        await menu.evaluate((one) => one.scrollWidth <= one.clientWidth),
        true,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(`plan usage · ${language} · ${theme}`);
  }
  console.log(JSON.stringify({ passed: true, output }));
} finally {
  await browser?.close();
  await server.close();
}
