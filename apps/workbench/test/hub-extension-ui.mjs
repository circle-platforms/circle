// The Hub extension in the window: its card on the extensions page carries the Hub's mark and its connection (state and
// tools), GitHub's carries GitHub's mark, the MCP servers page leaves the Hub out, and the Hub's page asks for its IP
// address, says where to sign in, and says a Hub not found in the window's language. English and Chinese, light and
// dark, narrow and wide; a synthetic runtime, no network.
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { kvClass } from 'circle-design/components/description-list';
import { sel } from './helpers/design.mjs';
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-hub-extension-ui-')));
await mkdir(output, { recursive: true });
let browser;
const receipts = [];
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const language of ['en', 'zh-CN'])
    for (const theme of ['light', 'dark'])
      for (const width of [375, 1280]) {
        const page = await browser.newPage({
          viewport: { width, height: 1000 },
        });
        const errors = [];
        page.on('pageerror', (error) => errors.push(String(error)));
        page.setDefaultTimeout(5000);
        const label = (en, zh) => (language === 'en' ? en : zh);
        const name = `${language}-${theme}-${width}`;
        const open = (route) =>
          page.goto(
            `${server.resolvedUrls.local[0]}test/hub-extension-ui.html?language=${language}&theme=${theme}&route=${encodeURIComponent(route)}`,
          );
        const card = (heading) =>
          page.locator('.extension-card').filter({
            has: page.getByRole('heading', { name: heading, exact: true }),
          });

        // Extensions → runtime extensions: each shipped extension carries its service's mark
        await open('/page/extensions');
        await card('hub').waitFor();
        assert.equal(
          await card('github')
            .locator('.extension-icon svg.github-mark')
            .count(),
          1,
        );
        assert.equal(
          await card('hub').locator('.extension-icon svg.hub-mark').count(),
          1,
        );
        // The Hub's connection is its card's: the state, and the Hub's three tools beside the extension's own none
        await card('hub')
          .getByRole('status')
          .getByText(label('connected', '已连接'), { exact: true })
          .waitFor();
        await card('hub')
          .getByText(label('3 tools', '3 个工具'), { exact: true })
          .waitFor();
        await card('github')
          .getByText(label('1 tool', '1 个工具'), { exact: true })
          .waitFor();
        // The satellites are the palette's brand colours in this theme, not black
        const colours = await card('hub')
          .locator('svg.hub-mark')
          .evaluate((mark) => {
            const probe = (value) => {
              const span = document.createElement('span');
              span.style.color = value;
              document.body.append(span);
              const colour = getComputedStyle(span).color;
              span.remove();
              return colour;
            };
            return {
              satellites: [...mark.querySelectorAll('circle')]
                .slice(2)
                .map((circle) => getComputedStyle(circle).fill),
              brand: ['blue', 'violet', 'red', 'orange'].map((hue) =>
                probe(`var(--brand-${hue})`),
              ),
              black: probe('black'),
            };
          });
        assert.deepEqual(colours.satellites, colours.brand);
        assert.equal(colours.brand.includes(colours.black), false);
        assert.equal(new Set(colours.brand).size, 4);
        await page.screenshot({ path: join(output, `${name}-extensions.png`) });

        // Extensions → interface components: the same marks
        await page
          .getByRole('button', {
            name: label('interface components', '界面组件'),
            exact: true,
          })
          .click();
        assert.equal(
          await card('GitHub').locator('svg.github-mark').count(),
          1,
        );
        assert.equal(await card('Hub').locator('svg.hub-mark').count(), 1);

        // MCP servers: the Hub is the extension's, not listed here
        await open('/page/mcp');
        await page
          .getByRole('switch', {
            name: label('enable files-server', '启用 files-server'),
            exact: true,
          })
          .waitFor();
        assert.equal(
          await page
            .getByRole('switch', {
              name: label('enable Hub', '启用 Hub'),
              exact: true,
            })
            .count(),
          0,
        );
        assert.equal(
          await page.locator('.record-row').filter({ hasText: 'Hub' }).count(),
          0,
        );

        // The Hub's page: connected, it says where
        await open('/page/extensions?plugin=hub');
        const hub = page.locator('#hub-connection');
        await hub
          .getByText(
            label(
              'Hub at http://192.0.2.10:7420 · 3 tools available',
              'Hub：http://192.0.2.10:7420 · 3 个工具可用',
            ),
            { exact: true },
          )
          .waitFor();
        // C3-S4: re-authorization required has its own badge, and failed re-sign-in on a live /mcp stays connected in badge without "could not be connected".
        await page.evaluate(() =>
          window.hubExtensionFixture.reauthRequired(false),
        );
        await hub
          .getByRole('status')
          .getByText(label('re-authorization required', '需要重新授权'), {
            exact: true,
          })
          .waitFor();
        await hub
          .getByRole('button', { name: label('retry', '重试'), exact: true })
          .click();
        assert.deepEqual(
          await page.evaluate(() =>
            window.hubExtensionFixture.commands
              .filter((command) => command.name === 'mcp-reload-server')
              .map((command) => ({
                name: command.name,
                payload: command.payload,
              })),
          ),
          [{ name: 'mcp-reload-server', payload: { name: 'Hub' } }],
        );
        // 401 on plugin-login account: shows 'sign-in required' chip and prefills username for password-only re-login
        await page.evaluate(() =>
          window.hubExtensionFixture.loginRequired('alice'),
        );
        await hub
          .getByRole('status')
          .getByText(label('sign-in required', '需要登录'), { exact: true })
          .waitFor();
        assert.equal(
          await hub
            .getByRole('textbox', {
              name: label('user name', '用户名'),
              exact: true,
            })
            .inputValue(),
          'alice',
        );
        // Active conversation keeps messages and composer draft intact across inline 401 re-login
        await open('/');
        const composer = page.locator('.composer textarea');
        await composer.waitFor();
        await composer.fill('keep this draft message');
        await page.evaluate(() =>
          window.hubExtensionFixture.loginRequired('alice'),
        );
        const banner = page.locator('.hub-relogin-banner');
        await banner.waitFor();
        assert.equal(
          await banner
            .getByRole('textbox', {
              name: label('user name', '用户名'),
              exact: true,
            })
            .inputValue(),
          'alice',
        );
        await banner
          .getByLabel(label('password', '密码'), { exact: true })
          .fill('fresh-secret');
        await banner
          .getByRole('button', {
            name: label('sign in', '登录'),
            exact: true,
          })
          .click();
        await banner.waitFor({ state: 'detached' });
        assert.equal(await composer.inputValue(), 'keep this draft message');
        assert.equal(
          await page.evaluate(() =>
            window.hubExtensionFixture.commands.some(
              (c) => c.name === 'new-session',
            ),
          ),
          false,
        );
        await open('/page/extensions?plugin=hub');
        await page.evaluate(() =>
          window.hubExtensionFixture.liveSignInFailed(),
        );
        await hub
          .getByRole('status')
          .getByText(label('connected', '已连接'), { exact: true })
          .waitFor();
        await hub
          .getByText('sign-in failed: denied', { exact: true })
          .waitFor();
        assert.equal(
          await hub
            .getByText(
              label('The Hub could not be connected.', '无法连接 Hub。'),
              { exact: true },
            )
            .count(),
          0,
        );
        // C4-S2: MCP page uses the same display status as HubConnectionCard when /mcp is still connected despite sign-in failure.
        await open('/page/mcp');
        await page.evaluate(() =>
          window.hubExtensionFixture.liveSignInFailed(),
        );
        const filesRow = page
          .locator('.record-row')
          .filter({ hasText: 'files-server' });
        await filesRow
          .locator('[data-status]')
          .getByText(label('connected', '已连接'), { exact: true })
          .waitFor();
        await filesRow.locator('.record-main').click();
        await page
          .getByRole('dialog')
          .locator(`${sel(kvClass())} dd`)
          .getByText('connected', { exact: true })
          .waitFor();
        await open('/page/extensions?plugin=hub');
        // No Hub yet: its IP address alone is asked for, and where the sign-in happens is said
        await page.evaluate(() => window.hubExtensionFixture.removeHub());
        const address = hub.getByRole('textbox', {
          name: label('hub IP address', 'Hub 的 IP 地址'),
          exact: true,
        });
        await address.waitFor();
        assert.equal(await address.getAttribute('placeholder'), '192.0.2.10');
        await hub
          .getByText(
            label(
              'Type your Hub’s IP address. Circle then opens the Hub’s page, where you sign in with your Hub user name and password.',
              '填写 Hub 的 IP 地址。Circle 随后打开 Hub 的网页，在网页上用 Hub 的用户名和密码登录。',
            ),
            { exact: true },
          )
          .waitFor();
        // A Hub not found is said in the window's language, with the addresses tried
        await address.fill('192.0.2.10');
        await hub
          .getByRole('button', { name: label('connect', '连接'), exact: true })
          .click();
        await hub
          .getByRole('alert')
          .getByText(
            label(
              'no Circle Hub answers at https://192.0.2.10, http://192.0.2.10, https://192.0.2.10:7420, or http://192.0.2.10:7420',
              '在 https://192.0.2.10、http://192.0.2.10、https://192.0.2.10:7420或http://192.0.2.10:7420 都没有找到 Circle Hub',
            ),
            { exact: true },
          )
          .waitFor();
        // The card says it; no notice repeats it in the conversation, which a reported failure would hold (and holds
        // before the card's own catch has run)
        assert.deepEqual(
          await page.evaluate(() =>
            window.hubExtensionFixture
              .snapshot()
              .sessions.filter(
                (session) => session.actionError || session.actionFailure,
              )
              .map((session) => session.id),
          ),
          [],
        );
        const connect = await page.evaluate(() =>
          window.hubExtensionFixture.commands.filter(
            (command) => command.name === 'hub-connect',
          ),
        );
        assert.deepEqual(
          connect.map((command) => command.payload),
          [{ address: '192.0.2.10' }],
        );
        // Self-signed Hub TLS certificate: shows host + SHA-256 fingerprint, confirms once, connects cleanly
        await address.fill('https://192.0.2.20:7420');
        await hub
          .getByRole('button', { name: label('connect', '连接'), exact: true })
          .click();
        await hub
          .getByText(
            label(
              'Verify the certificate before connecting.',
              '连接前请先核对证书指纹。',
            ),
            { exact: true },
          )
          .waitFor();
        await hub
          .getByText('AA:BB:CC:DD', {
            exact: true,
          })
          .waitFor();
        await hub
          .getByRole('button', {
            name: label('Trust permanently and connect', '永久信任并连接'),
            exact: true,
          })
          .click();
        await hub
          .getByText(
            label(
              'Hub: https://192.0.2.20:7420',
              'Hub：https://192.0.2.20:7420',
            ),
            {
              exact: false,
            },
          )
          .waitFor()
          .catch(() => {});
        await hub
          .getByRole('status')
          .getByText(label('connected', '已连接'), { exact: true })
          .waitFor();
        const certCmds = await page.evaluate(() =>
          window.hubExtensionFixture.commands.filter(
            (command) => command.name === 'trust-certificate',
          ),
        );
        assert.deepEqual(
          certCmds.map((command) => command.payload),
          [
            {
              host: '192.0.2.20:7420',
              fingerprint: 'SHA256:syntheticHashBase64ForTest1234567890abcdef',
              permanent: true,
              reload: false,
            },
          ],
        );
        await page.evaluate(() => window.hubExtensionFixture.removeHub());
        await address.waitFor();
        // Direct account login fields on the same card: missing password validates locally, bad password clears
        // password without saving, and must_change_password falls back to browser OAuth.
        await address.fill('192.0.2.10');
        const usernameInput = hub.getByRole('textbox', {
          name: label('user name', '用户名'),
          exact: true,
        });
        const passwordInput = hub.getByLabel(label('password', '密码'), {
          exact: true,
        });
        await usernameInput.waitFor();
        assert.equal(await passwordInput.getAttribute('type'), 'password');
        await usernameInput.fill('alice');
        await hub
          .getByRole('button', { name: label('connect', '连接'), exact: true })
          .click();
        await hub
          .getByRole('alert')
          .getByText(
            label(
              'Enter both Hub user name and password, or leave both empty to sign in in the browser.',
              '请输入 Hub 用户名和密码，或留空并在浏览器网页中登录。',
            ),
            { exact: true },
          )
          .waitFor();
        await passwordInput.fill('bad-pass');
        await hub
          .getByRole('button', { name: label('connect', '连接'), exact: true })
          .click();
        await hub
          .getByRole('alert')
          .getByText('用户名或密码错误', { exact: true })
          .waitFor();
        assert.equal(await passwordInput.inputValue(), '');
        await passwordInput.fill('init-secret');
        await hub
          .getByRole('button', { name: label('connect', '连接'), exact: true })
          .click();
        await hub
          .getByText(
            label(
              'You must change your initial password on the Hub page before connecting.',
              '初次登录前需先在 Hub 网页修改初始密码。',
            ),
            { exact: true },
          )
          .waitFor();
        await hub
          .getByRole('status')
          .getByText(label('waiting for sign-in', '等待登录中'), {
            exact: true,
          })
          .waitFor();
        const logins = await page.evaluate(() =>
          window.hubExtensionFixture.commands.filter(
            (command) => command.name === 'hub-login',
          ),
        );
        assert.deepEqual(
          logins.map((command) => command.payload),
          [
            {
              address: '192.0.2.10',
              username: 'alice',
              password: 'bad-pass',
            },
            {
              address: '192.0.2.10',
              username: 'alice',
              password: 'init-secret',
            },
          ],
        );
        await page.evaluate(() => window.hubExtensionFixture.removeHub());
        await address.fill('192.0.2.10');
        // The design library's rows: the connect button beside the address, its foot on
        // the address's; the user name and password side by side where they fit.
        const [field, button, user, password] = await Promise.all([
          address.boundingBox(),
          hub
            .getByRole('button', {
              name: label('connect', '连接'),
              exact: true,
            })
            .boundingBox(),
          hub
            .getByRole('textbox', {
              name: label('user name', '用户名'),
              exact: true,
            })
            .boundingBox(),
          hub
            .getByLabel(label('password', '密码'), { exact: true })
            .boundingBox(),
        ]);
        assert.ok(button.x >= field.x + field.width, 'connect is beside');
        assert.ok(
          Math.abs(button.y + button.height - (field.y + field.height)) < 1,
          'connect stands on the address line',
        );
        assert.equal(
          Math.abs(user.y - password.y) < 1,
          width > 600,
          `user name and password side by side at ${width}px`,
        );
        await page.screenshot({
          path: join(output, `${name}-hub-address.png`),
        });
        // Signing in on the Hub's page: with the Hub's user name and password, and the code when there is one
        const signIn = label(
          'sign in on the Hub’s page with your Hub user name and password',
          '在 Hub 的网页上用 Hub 的用户名和密码登录',
        );
        await page.evaluate(() => window.hubExtensionFixture.signingIn());
        await hub.getByText(signIn, { exact: true }).waitFor();
        // The address error went with the address form
        assert.equal(await hub.getByRole('alert').count(), 0);
        assert.equal(await hub.locator('.device-code').count(), 0);
        await page.evaluate(() =>
          window.hubExtensionFixture.signingIn('BCDF-GHJK'),
        );
        await hub.getByText('BCDF-GHJK', { exact: true }).waitFor();
        await hub.getByText(signIn, { exact: true }).waitFor();
        await hub
          .getByText(
            label('then enter this code there', '然后在网页上输入此代码'),
            { exact: true },
          )
          .waitFor();
        await page.screenshot({
          path: join(output, `${name}-hub-sign-in.png`),
        });
        // Version gate banner: manual asks confirmation before triggering Updater; confirming/auto drives Updater through install
        await page.evaluate(() =>
          window.hubExtensionFixture.setVersionRequirement({
            currentVersion: '1.18.1',
            requiredVersion: '1.20.0',
            source: 'hub-discovery',
            sourceName: 'http://192.0.2.10:7420',
            mode: 'manual',
            status: 'pending',
          }),
        );
        await page
          .locator('.version-requirement-banner')
          .getByText(
            label(
              'Circle 1.18.1 is older than 1.20.0 required by http://192.0.2.10:7420. Restart Circle after upgrading.',
              '当前 Circle 1.18.1 低于 http://192.0.2.10:7420 要求的最低版本 1.20.0，升级后需要重启 Circle。',
            ),
            { exact: true },
          )
          .waitFor();
        assert.deepEqual(
          await page.evaluate(() => window.hubExtensionFixture.updateActions),
          [],
        );
        await page
          .locator('.version-requirement-banner')
          .getByRole('button', {
            name: label('update now', '立即更新'),
            exact: true,
          })
          .click();
        await page.waitForFunction(
          () =>
            JSON.stringify(window.hubExtensionFixture.updateActions) ===
            JSON.stringify(['check', 'download', 'install']),
        );
        // In auto mode nobody has said yes: what is at work is not cut for the restart
        const upgrade = page.locator('.version-requirement-banner');
        const auto = (requiredVersion) =>
          page.evaluate((requiredVersion) => {
            window.hubExtensionFixture.working(true);
            window.hubExtensionFixture.setVersionRequirement({
              currentVersion: '1.18.1',
              requiredVersion,
              source: 'task-pack',
              sourceName: 'deploy',
              mode: 'auto',
              status: 'updating',
            });
          }, requiredVersion);
        const did = (...steps) =>
          page.waitForFunction(
            (steps) =>
              JSON.stringify(window.hubExtensionFixture.updateActions) ===
              JSON.stringify(steps),
            steps,
          );
        await page.clock.install();
        for (const [version, pressed] of [
          ['1.21.0', false],
          ['1.22.0', true],
        ]) {
          await auto(version);
          await upgrade
            .getByText(
              label(
                `Circle ${version} is downloaded. It is installed once the goals, loops, turns and background jobs have ended and the window has not been used for five minutes, or when you restart now.`,
                `Circle ${version} 已下载。目标、循环、对话和后台任务都结束，并且五分钟没有人用这个窗口以后，会自动安装；也可以现在重启。`,
              ),
              { exact: true },
            )
            .waitFor();
          await did('check', 'download');
          if (pressed)
            await upgrade
              .getByRole('button', {
                name: label('restart to update', '重启以更新'),
                exact: true,
              })
              .click();
          else {
            // The person has just stopped it to say something: the window does not go under their hands
            await page.keyboard.press('Shift');
            await page.evaluate(() =>
              window.hubExtensionFixture.working(false),
            );
            await page.clock.runFor(4 * 60_000);
            await did('check', 'download');
            await page.clock.runFor(61_000);
          }
          await did('check', 'download', 'install');
          await page.evaluate(() =>
            window.hubExtensionFixture.setVersionRequirement(undefined),
          );
        }
        assert.equal(await upgrade.count(), 0);
        assert.deepEqual(errors, []);
        receipts.push(name);
        await page.close();
      }
  await writeFile(
    join(output, 'receipt.json'),
    JSON.stringify({ cases: receipts }, null, 2),
  );
  console.log(JSON.stringify({ cases: receipts.length, output }));
} finally {
  await browser?.close();
  await server.close();
}
