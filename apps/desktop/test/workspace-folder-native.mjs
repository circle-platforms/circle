// The real window when a conversation's folder is renamed, deleted or made again: the banner, the move to another
// folder with the system's dialog stubbed, /cd, and a start without the folder.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { patience } from './helpers/patience.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);
const temp = await realpath(await mkdtemp(join(tmpdir(), 'circle-folder-')));
const chinese = /^zh/.test(process.env.CIRCLE_WORKBENCH_LANGUAGE ?? '');
const output = resolve(
  root,
  '../../outputs/workspace-folder',
  `${process.env.CIRCLE_DESKTOP_EXECUTABLE ? 'packaged' : 'development'}${chinese ? '-zh' : ''}`,
);
await mkdir(output, { recursive: true });
const project = join(temp, 'shop');
const renamed = join(temp, 'shop renamed');
await mkdir(project);
await writeFile(join(project, 'AGENTS.md'), 'Instructions of the shop.\n');
const says = (id, content) => ({
  message: { id, role: 'assistant', content },
});
const runs = (id) => ({
  message: {
    id,
    role: 'assistant',
    content: '',
    tool_calls: [{ id, name: 'execute', args: { command: 'echo ran' } }],
  },
});
const fixture = join(temp, 'model.json');
await writeFile(
  fixture,
  JSON.stringify({
    replies: [
      says('ready', 'ready in the shop'),
      runs('gone'),
      says('gone-answer', 'the folder is gone'),
      runs('moved'),
      says('moved-answer', 'working in the renamed shop'),
      runs('again'),
      says('again-answer', 'the folder is back'),
      ...Array.from({ length: 10 }, (_, i) => says(`spare-${i}`, 'title')),
    ],
  }),
);
const env = {
  ...process.env,
  CIRCLE_HOME: join(temp, 'home'),
  CIRCLE_WORKBENCH_DATA_DIR: join(temp, 'data'),
  CIRCLE_WORKBENCH_MODE: 'live',
  CIRCLE_WORKBENCH_TEST_PROFILE: JSON.stringify({}),
  CIRCLE_DESKTOP_RUNTIME_FIXTURE: fixture,
};
delete env.ELECTRON_RUN_AS_NODE;
if (process.env.CIRCLE_DESKTOP_EXECUTABLE)
  env.PATH =
    process.platform === 'win32'
      ? `${process.env.SystemRoot}\\System32`
      : '/usr/bin:/bin:/usr/sbin:/sbin';
const word = chinese
  ? {
      gone: /已不存在：被删除、改名或搬走了/,
      choose: '选择文件夹…',
      trustMove: '信任并移到这里',
      message: '消息',
      send: '发送消息',
      cancelled: /移到另一个文件夹/,
    }
  : {
      gone: /is gone: it was deleted, renamed or moved/,
      choose: 'choose folder…',
      trustMove: 'trust and move here',
      message: 'message',
      send: 'send message',
      cancelled: /move to another folder/,
    };
let app;
let page;
const errors = [];
const start = async () => {
  app = await electron.launch({
    chromiumSandbox: true,
    executablePath:
      process.env.CIRCLE_DESKTOP_EXECUTABLE ?? require('electron'),
    args: [resolve(process.env.CIRCLE_DESKTOP_APP_PATH ?? root)],
    cwd: root,
    env,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(patience(15000));
  page.on('pageerror', (error) => errors.push(String(error)));
  await page
    .getByRole('textbox', { name: word.message, exact: true })
    .waitFor();
};
/** What the system's folder dialog gives next; nothing is a cancel. */
const choosing = (path) =>
  app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = async () =>
      chosen
        ? { canceled: false, filePaths: [chosen] }
        : { canceled: true, filePaths: [] };
  }, path);
const state = () =>
  page.evaluate(
    async () => (await window.circleDesktop.runtimeState()).snapshot,
  );
const active = async () => {
  const snapshot = await state();
  return snapshot.sessions.find((row) => row.id === snapshot.activeSessionId);
};
const command = async (name, payload = {}) => {
  const reply = await page.evaluate(
    async ({ name, payload }) => {
      const current = await window.circleDesktop.runtimeState();
      return window.circleDesktop.runtimeCommand({
        id: crypto.randomUUID(),
        name,
        payload,
        sessionId: current.snapshot.activeSessionId,
      });
    },
    { name, payload },
  );
  assert.equal(reply.ok, true, `${name}: ${reply.error}`);
  return reply.data;
};
const send = async (text) => {
  await page
    .getByRole('textbox', { name: word.message, exact: true })
    .fill(text);
  await page.getByRole('button', { name: word.send, exact: true }).click();
};
const shot = async (name) => {
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(output, `${name}-${colorScheme}.png`) });
  }
};
try {
  await start();
  await choosing(project);
  const grant = await page.evaluate(() =>
    window.circleDesktop.chooseWorkspace(),
  );
  const { workspaceId } = await command('open-workspace', {
    workspaceGrant: grant.id,
  });
  await command('trust', { workspaceId, enabled: true });
  const { sessionId } = await command('begin-session', {
    workspaceId,
    text: 'hello shop',
    display: 'hello shop',
  });
  await page.evaluate((id) => {
    location.hash = `/session/${id}`;
  }, sessionId);
  await page.getByText('ready in the shop', { exact: true }).waitFor();
  await command('set-mode', { mode: 'auto' });

  // Renamed on disk: the conversation answers, and the window says what is wrong and how to go on
  await rename(project, renamed);
  await send('still there?');
  await page.getByText('the folder is gone', { exact: true }).waitFor();
  const banner = page.getByTestId('folder-banner');
  await banner.waitFor();
  assert.match(await banner.innerText(), word.gone);
  assert.match(await banner.innerText(), /shop/);
  await shot('gone');

  // Moved to where the project is now, trusted on the way
  await choosing(renamed);
  await banner.getByRole('button', { name: word.choose, exact: true }).click();
  const move = page.getByRole('button', { name: word.trustMove, exact: true });
  await move.waitFor();
  await page.getByRole('dialog').getByText(renamed, { exact: true }).waitFor();
  await shot('move');
  await move.click();
  await banner.waitFor({ state: 'detached' });
  assert.equal((await active()).id, sessionId);
  assert.equal((await active()).executionPath, renamed);
  await send('and here?');
  await page
    .getByText('working in the renamed shop', { exact: true })
    .waitFor();
  await shot('moved');

  // Deleted and made again at the same path: work goes on without a restart
  await rm(renamed, { recursive: true });
  await mkdir(renamed);
  await send('and now?');
  await page.getByText('the folder is back', { exact: true }).waitFor();
  assert.equal(await banner.count(), 0);

  // /cd opens the same dialog; a cancel in the system's dialog closes it
  await choosing(null);
  await send('/cd');
  await page.waitForTimeout(500);
  assert.equal(
    await page.getByRole('dialog').filter({ hasText: word.cancelled }).count(),
    0,
  );
  assert.equal((await active()).executionPath, renamed);

  // Started again without the folder: the window opens, and the conversation is there to read
  await app.close();
  await rm(renamed, { recursive: true });
  await start();
  await command('select-session', { id: sessionId });
  await page.evaluate((id) => {
    location.hash = `/session/${id}`;
  }, sessionId);
  await page.getByText('the folder is back', { exact: true }).waitFor();
  await page.getByTestId('folder-banner').waitFor();
  // The banner says it once: nothing else the window asks for fails over it
  await page.waitForTimeout(1000);
  assert.equal(await page.getByText(/The workspace folder/).count(), 0);
  assert.equal(
    await page.getByText(word.gone).count(),
    1,
    'only the banner names the folder that is gone',
  );
  await shot('restarted');
  assert.deepEqual(errors, []);
  console.log(`workspace folder journey passed · ${output}`);
} catch (error) {
  await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  console.error('page errors', errors);
  throw error;
} finally {
  await app?.close().catch(() => {});
  await rm(temp, { recursive: true, force: true, maxRetries: 10 });
}
