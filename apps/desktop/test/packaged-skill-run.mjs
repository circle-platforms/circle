// Verify the packaged Node actually executes a pack's TypeScript entry on Windows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDesktop } from './helpers/launch.mjs';
import { saveSecret } from '../../../src/secrets.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import { patience } from './helpers/patience.mjs';

if (process.platform !== 'win32') {
  console.log('packaged skill_run acceptance runs on Windows');
  process.exit(0);
}

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);
const temp = await mkdtemp(join(tmpdir(), 'circle-issue-575-工作区 空格-'));
const data = join(temp, 'data');
const home = join(data, 'runtime-home');
const workspace = join(temp, '工作区 with spaces');
const skills = join(home, '.agents', 'skills', 'recompose');
const output = join(root, 'artifacts', 'packaged-skill-run');
const journal = join(temp, 'requests.jsonl');
const fixturePath = join(temp, 'fixture.json');
const secret = 'synthetic-token-575';
const checks = [];
let app;
let page;
let nativeStdout = '';
let nativeErrors = '';
let childPid = null;
let processExit = null;
let processClose = null;
let jobObservation;

const files = {
  'SKILL.md':
    '---\nname: recompose\ndescription: Synthetic issue 575 pack.\n---\n\n# recompose\n',
  'functions/usage.ts':
    "export function usageText(): string { return 'Usage: check-record.ts --file <path>'; }\n",
  'tools/check-record.ts': `import { writeFileSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import { usageText } from '../functions/usage.ts';
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error(usageText());
  process.exit(2);
}
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
writeFileSync('check-record-receipt.json', JSON.stringify({
  execPath: process.execPath,
  args,
  stdin: Buffer.concat(chunks).toString('utf8'),
  cwd: process.cwd(),
  options: process.env.NODE_OPTIONS,
  execArgv: process.execArgv,
  heap: getHeapStatistics().heap_size_limit,
}));
console.log('checked:' + Buffer.concat(chunks).toString('utf8').trim());
`,
};
const manifest = {
  schema: 'pack@1',
  id: 'recompose',
  version: '1.2.7',
  files: Object.entries(files)
    .map(([path, content]) => ({
      path,
      sha256: createHash('sha256').update(content).digest('hex'),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => a.path.localeCompare(b.path)),
};

const state = () =>
  page.evaluate(
    async () => (await window.circleDesktop.runtimeState()).snapshot,
  );
const command = (name, payload = {}, sessionId) =>
  page.evaluate(
    async ({ name, payload, sessionId }) =>
      window.circleDesktop.runtimeCommand({
        id: crypto.randomUUID(),
        name,
        payload,
        sessionId,
      }),
    { name, payload, sessionId },
  );
const requests = async () => {
  try {
    const text = await readFile(journal, 'utf8');
    return text.trim()
      ? text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};
const until = async (check, description) => {
  const deadline = Date.now() + patience(30_000);
  while (!(await check())) {
    assert(Date.now() < deadline, description);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

try {
  await mkdir(workspace, { recursive: true });
  await mkdir(skills, { recursive: true });
  await mkdir(output, { recursive: true });
  await mkdir(join(home, 'cache'), { recursive: true });
  await writeFile(
    join(home, 'cache', 'models-dev.json'),
    JSON.stringify({ schema: 'circle.models-dev/v1', providers: {} }),
  );
  for (const [name, content] of Object.entries(files)) {
    const destination = join(skills, ...name.split('/'));
    await mkdir(resolve(destination, '..'), { recursive: true });
    await writeFile(destination, content);
  }
  await writeFile(join(skills, 'pack.json'), JSON.stringify(manifest));
  saveSettings(
    {
      ...trustFolder(defaultSettings(), workspace),
      variables: { NODE_OPTIONS: '--max-old-space-size=6144' },
    },
    home,
  );
  saveSecret(home, 'HUB_TOKEN', secret);
  await writeFile(
    fixturePath,
    JSON.stringify({
      model: 'issue-575-fixture',
      requestsPath: journal,
      replies: [
        {
          message: {
            id: 'issue-575-usage',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call-usage',
                name: 'skill_run',
                args: { pack: 'recompose', script: 'tools/check-record.ts' },
              },
            ],
          },
        },
        {
          message: {
            id: 'issue-575-real-call',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call-real',
                name: 'skill_run',
                args: {
                  pack: 'recompose',
                  script: 'tools/check-record.ts',
                  args: ['--file', '记录 空格.json'],
                  stdin: '%HUB_TOKEN%\n',
                  background: true,
                },
              },
            ],
          },
        },
        {
          message: {
            id: 'issue-575-done',
            role: 'assistant',
            content: 'pack script finished',
          },
        },
      ],
    }),
  );
  const appRoot = resolve(process.env.CIRCLE_DESKTOP_APP_PATH ?? root);
  const expectedNode = join(
    process.env.CIRCLE_DESKTOP_EXECUTABLE
      ? join(appRoot, 'resources', 'app.asar.unpacked')
      : appRoot,
    'dist',
    'tools',
    'node',
    'bin',
    'node.exe',
  );
  const env = {
    ...process.env,
    CIRCLE_HOME: home,
    CIRCLE_WORKBENCH_DATA_DIR: data,
    CIRCLE_WORKBENCH_MODE: 'live',
    CIRCLE_WORKBENCH_LANGUAGE: 'en-US',
    CIRCLE_WORKBENCH_TEST_PROFILE: JSON.stringify({ workspace }),
    CIRCLE_WORKBENCH_BACKGROUND_TEST: '1',
    CIRCLE_NO_MODELS_REFRESH: '1',
    CIRCLE_DESKTOP_RUNTIME_FIXTURE: fixturePath,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.env.CIRCLE_DESKTOP_EXECUTABLE)
    env.PATH = `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`;
  app = await launchDesktop({
    chromiumSandbox: true,
    executablePath:
      process.env.CIRCLE_DESKTOP_EXECUTABLE ?? require('electron'),
    args: [appRoot],
    cwd: root,
    env,
    timeout: patience(45_000),
  });
  const child = app.process();
  childPid = child?.pid ?? null;
  if (child?.exitCode !== null && child?.exitCode !== undefined)
    processExit = { code: child.exitCode, signal: child.signalCode ?? null };
  child?.stdout?.on('data', (chunk) => {
    nativeStdout += String(chunk);
  });
  child?.stderr?.on('data', (chunk) => {
    nativeErrors += String(chunk);
  });
  child?.once('exit', (code, signal) => {
    processExit = { code, signal };
  });
  child?.once('close', (code, signal) => {
    processClose = { code, signal };
  });
  page =
    app.windows()[0] ?? (await app.firstWindow({ timeout: patience(45_000) }));
  await page.getByRole('textbox', { name: 'message', exact: true }).waitFor();
  const initialId = (await state()).activeSessionId;
  const grant = await page.evaluate(() =>
    window.circleDesktop.chooseWorkspace(),
  );
  assert.ok(grant, 'the native folder chooser returned the fixture workspace');
  const opened = await command(
    'open-workspace',
    { workspaceGrant: grant.id },
    initialId,
  );
  assert.equal(opened.ok, true, opened.error);
  const trusted = await command(
    'trust',
    { enabled: true, workspaceId: opened.data.workspaceId },
    initialId,
  );
  assert.equal(trusted.ok, true, trusted.error);
  const started = await command(
    'begin-session',
    {
      workspaceId: opened.data.workspaceId,
      text: 'prepare the synthetic workspace',
      prepareOnly: true,
    },
    initialId,
  );
  assert.equal(started.ok, true, started.error);
  const sessionId = started.data.sessionId;
  assert.equal(
    (await command('set-mode', { mode: 'auto' }, sessionId)).ok,
    true,
  );
  checks.push('the native application opens the synthetic workspace');
  assert.equal(
    (await command('prompt', { text: 'run the recompose tool' }, sessionId)).ok,
    true,
  );
  await until(async () => {
    if ((await requests()).length < 3) return false;
    try {
      await realpath(join(workspace, 'check-record-receipt.json'));
      return true;
    } catch {
      return false;
    }
  }, 'the packaged tool did not finish all three model turns');

  const recorded = await requests();
  const messages = recorded.flatMap((request) => request.messages);
  const usage = String(
    messages.find((message) => message.tool_call_id === 'call-usage')
      ?.content ?? '',
  );
  assert.match(usage, /Usage: check-record\.ts --file <path>/);
  assert.match(usage, /Exit code: 2/);
  checks.push('the no-argument script actually runs and returns exit code 2');
  const executed = String(
    messages.find((message) => message.tool_call_id === 'call-real')?.content ??
      '',
  );
  assert.match(executed, /In background:/);
  assert.equal(JSON.stringify(recorded).includes(secret), false);
  checks.push(
    'the accepted background script hides the token in the next model request',
  );
  const jobs = (await state()).jobs;
  const background = jobs.find((job) => job.toolCallId === 'call-real');
  assert.ok(background, JSON.stringify({ executed, jobs }));
  assert.ok(executed.includes(background.id.split(':').at(-1)));
  await until(async () => {
    const snapshot = await state();
    jobObservation = snapshot.jobs.map((job) => ({
      id: job.id,
      state: job.state,
      output: job.output.replaceAll(secret, '<redacted>'),
    }));
    const job = snapshot.jobs.find((row) => row.id === background.id);
    return (
      job?.state === 'completed' && job.output.includes('checked:%HUB_TOKEN%')
    );
  }, 'the accepted background job did not complete with its actual output');
  checks.push('the background job completes with its actual output');

  const receipt = JSON.parse(
    await readFile(join(workspace, 'check-record-receipt.json'), 'utf8'),
  );
  assert.equal(await realpath(receipt.execPath), await realpath(expectedNode));
  assert.notEqual(
    await realpath(receipt.execPath),
    await realpath(process.execPath),
  );
  assert.deepEqual(receipt.args, ['--file', '记录 空格.json']);
  assert.equal(receipt.stdin, `${secret}\n`);
  assert.equal(await realpath(receipt.cwd), await realpath(workspace));
  checks.push(
    'the packaged node writes a real receipt with exact arguments, stdin and Unicode workspace',
  );
  assert.equal(
    receipt.options,
    '--max-old-space-size=6144',
    JSON.stringify(receipt),
  );
  assert.ok(receipt.heap >= 6144 * 1024 * 1024, String(receipt.heap));
  checks.push('the selected heap limit reaches the actual packaged child');
  const info = await page.evaluate(() => window.circleDesktop.info());
  await writeFile(join(output, 'stdout.log'), nativeStdout);
  await writeFile(join(output, 'stderr.log'), nativeErrors);
  await writeFile(
    join(output, 'receipt.json'),
    JSON.stringify(
      {
        checks,
        packaged: info.packaged,
        expectedNode,
        requests: recorded.length,
        pid: childPid,
        stdout: nativeStdout,
        nativeErrors,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    JSON.stringify({ checks: checks.length, packaged: info.packaged, output }),
  );
} catch (error) {
  let windowCount = null;
  try {
    windowCount = app?.windows().length ?? 0;
  } catch {
    windowCount = null;
  }
  await mkdir(output, { recursive: true }).catch(() => {});
  await writeFile(join(output, 'stdout.log'), nativeStdout).catch(() => {});
  await writeFile(join(output, 'stderr.log'), nativeErrors).catch(() => {});
  await writeFile(
    join(output, 'failure.json'),
    JSON.stringify(
      {
        error: String(error?.stack ?? error),
        pid: childPid,
        windowCount,
        exit: processExit,
        close: processClose,
        stdout: nativeStdout,
        nativeErrors,
        jobs: jobObservation,
        requests: await requests().catch(() => []),
      },
      null,
      2,
    ) + '\n',
  );
  throw error;
} finally {
  await app?.close();
  await rm(temp, { recursive: true, force: true });
}
