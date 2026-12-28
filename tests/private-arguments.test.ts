import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, type StdioOptions } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { JobRegistry } from '../src/jobs.js';
import { Sandbox } from '../src/sandbox.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { saveSecret } from '../src/secrets.js';
import { runTool } from '../src/local_skills.js';
import { defaultSettings } from '../src/settings.js';
import { shellProgram } from '../src/confinement.js';
import { givePrivately, privateCommand } from '../src/private_arguments.js';
import type { Message } from '../src/types.js';
import {
  cleanup,
  processGone,
  scratch,
  until,
  writtenPids,
  isolatedRuntimeOptions,
} from './helpers.js';
import { confinementOrSkip, confinementScene } from './confinement-scene.js';

type Test = Parameters<typeof scratch>[0];
const SECRET = 'q9z8-x7w6-v5u4-synthetic';
// cmd.exe reads a command line only from its arguments; the scripts of packs start the same way everywhere
const posix = {
  skip: process.platform === 'win32' && 'the shell of Windows has no such way',
};
const signal = () => new AbortController().signal;
/**
 * Writes the arguments of every process of the command's own group into a file: the shell's, and those of what it
 * started. Only of that group: another process of the machine is none of the test's business.
 */
const ARGUMENTS =
  "ps -ww -A -o pgid= -o args= | awk -v g=$$ '$1 == g' > arguments.txt";
const listed = (folder: string): string => {
  const text = readFileSync(join(folder, 'arguments.txt'), 'utf8');
  assert.match(text, /\/bin\/sh|sh -c/, 'the shell itself is in the list');
  return text;
};
/** A program that keeps what it was given on standard input. */
const KEEP = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync('given.txt', require('fs').readFileSync(0))"`;

/** What a shell started this way prints, and how it ends. */
async function run(
  args: string[],
  folder: string,
  input?: string,
  shell = '/bin/sh',
): Promise<{
  out: string;
  err: string;
  code: number | null;
  signal: string | null;
}> {
  const stdio: StdioOptions = ['ignore', 'pipe', 'pipe'];
  if (input !== undefined) stdio.push('pipe');
  const child = spawn(shell, args, { cwd: folder, stdio });
  givePrivately(child, input);
  // Apart: which of two pipes is read first is not the shell's doing
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk) => (out += chunk));
  child.stderr!.on('data', (chunk) => (err += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ out, err, code, signal }));
  });
}

test(
  'a command the shell reads from its pipe runs as one it is given as an argument',
  posix,
  async (t) => {
    const folder = scratch(t);
    for (const command of [
      'echo hi',
      'echo "$0" "$#" "[$*]" "[$1]"',
      'exit 7',
      'false',
      'no_such_program_here',
      'echo a\nno_such_program_here\necho b',
      "cat <<'EOF'\n%PATH% $HOME `date` \\ 'quoted' \"too\"\nEOF",
      "cat <<'EOF'\nlast\nEOF\n",
      'cat <<EOF\nno end of the document',
      'echo joined \\\n',
      'echo a\n\n\n',
      'echo 中文 é 😀 100%',
      'cat; echo "standard input was empty"',
      '(echo x >&3) 2>/dev/null; echo $?',
      'trap "echo bye" EXIT; echo hi',
      'set -e; false; echo not reached',
      'set -u; echo "$no_such_variable"; echo not reached',
      'for i in 1 2 3\ndo\n  echo $i\ndone',
      'f() { return 3; }; f; echo $?',
      'sleep 0.05 & wait; echo done',
      'cd / && pwd',
      'echo $LINENO\necho $LINENO',
      '(exit 4); echo $?',
      'kill -TERM $$',
      '# a comment alone',
      ' ',
      'env | grep -c "circle:end-of-command"',
      `echo ${'x'.repeat(100000)} | wc -c`,
      "echo '#circle:end-of-command'",
    ]) {
      const { args, input } = privateCommand(command);
      // What /bin/sh is on macOS, and on Debian and Ubuntu
      for (const shell of ['/bin/sh', '/bin/dash'].filter(existsSync)) {
        const read = await run(args, folder, input, shell);
        assert.deepEqual(
          // The one difference: dash says in its own messages that it is evaluating
          { ...read, err: read.err.replaceAll(' eval: ', ' ') },
          await run(shellProgram(command).args, folder, undefined, shell),
          `${shell}: ${command.slice(0, 80)}`,
        );
      }
    }
  },
);

test(
  'a command that did not reach the shell whole is not run, and one a shell cannot hold is refused',
  posix,
  async (t) => {
    const folder = scratch(t);
    const { args, input } = privateCommand('echo started > marker; echo end');
    for (const part of ['', input.slice(0, 22), input.slice(0, -1)]) {
      const result = await run(args, folder, part);
      assert.equal(result.code, 126);
      assert.match(result.err, /did not reach the shell whole/);
      assert.equal(existsSync(join(folder, 'marker')), false);
    }
    assert.equal((await run(args, folder, input)).out, 'end\n');
    assert.equal(existsSync(join(folder, 'marker')), true);
    assert.throws(() => privateCommand('echo a\0b'), /NUL/);
  },
);

const calls = (...tool_calls: NonNullable<Message['tool_calls']>) => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    tool_calls,
  } as Message,
});
const said = (content: string) => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content } as Message,
});
function runtimeWith(
  t: Test,
  model: ScriptedModel,
): { runtime: AgentRuntime; workspace: string; packs: string } {
  const root = scratch(t);
  const workspace = join(root, 'workspace');
  const packs = join(root, 'packs');
  mkdirSync(workspace);
  mkdirSync(packs);
  saveSecret(root, 'LAB_TOKEN', SECRET);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: root,
      userHome: join(root, 'user'),
      localSkillsRoot: packs,
      settings: defaultSettings(),
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.policy.setYolo(runtime.session.id, true);
  return { runtime, workspace, packs };
}

test(
  "a command a secret's value went into shows it in no process's arguments, in the foreground and in the background",
  posix,
  async (t) => {
    const command = `${ARGUMENTS}; ${KEEP} <<'EOF'\nBearer %LAB_TOKEN%\nEOF\necho "token %LAB_TOKEN%"; exit 3`;
    const model = new ScriptedModel([
      calls({ id: 'one', name: 'execute', args: { command } }),
      calls({
        id: 'two',
        name: 'execute',
        args: { command: `mkdir -p job; cd job; ${command}`, background: true },
      }),
      said('done'),
    ]);
    const { runtime, workspace } = runtimeWith(t, model);
    await runtime.harness.run('go');
    const result = (id: string) =>
      runtime.store
        .messages(runtime.session.id)
        .find((message) => message.tool_call_id === id)!;
    // The program got the value, the model its name, and the exit code is the command's own
    assert.equal(
      readFileSync(join(workspace, 'given.txt'), 'utf8'),
      `Bearer ${SECRET}\n`,
    );
    assert.equal(result('one').content, 'token %LAB_TOKEN%\n\nExit code: 3');
    assert.equal(listed(workspace).includes(SECRET), false);

    const job = runtime.jobs.list()[0]!;
    await until(() => runtime.jobs.get(job.id)!.status !== 'running');
    assert.equal(runtime.jobs.get(job.id)!.exitCode, 3);
    assert.equal(
      readFileSync(join(workspace, 'job', 'given.txt'), 'utf8'),
      `Bearer ${SECRET}\n`,
    );
    assert.equal(listed(join(workspace, 'job')).includes(SECRET), false);
    // What the interface shows of a running command is what it showed before
    assert.match(runtime.jobs.get(job.id)!.execution!.displayCommand!, /%LAB_/);
    assert.equal(JSON.stringify(model.requests).includes(SECRET), false);

    // The person's own command takes the value the same way
    for (const quiet of [false, true]) {
      const folder = quiet ? 'quiet' : 'own';
      await runtime.userShells.runLine(
        `mkdir -p ${folder}; cd ${folder}; ${command}`,
        quiet,
      );
      assert.equal(
        readFileSync(join(workspace, folder, 'given.txt'), 'utf8'),
        `Bearer ${SECRET}\n`,
      );
      assert.equal(listed(join(workspace, folder)).includes(SECRET), false);
    }
  },
);

test(
  'a job and a refusal tell of a secret by its name, also where the command is cut short',
  posix,
  async (t) => {
    // The first characters of the value: no redaction knows a part of it
    const part = SECRET.slice(0, 6);
    // The name just fits into what is shown, and the longer value would be cut: a title has 160 characters, a refusal quotes 200
    const beside = (shown: number) =>
      `: ${'x'.repeat(shown - 14)} %LAB_TOKEN% end`;
    const model = new ScriptedModel([
      calls({
        id: 'cut',
        name: 'execute',
        args: { command: `${beside(160)}; sleep 60`, background: true },
      }),
      calls({
        id: 'whole',
        name: 'execute',
        args: { command: ': %LAB_TOKEN%; sleep 60', background: true },
      }),
      calls({ id: 'poll', name: 'list_jobs', args: {} }),
      calls({ id: 'poll again', name: 'list_jobs', args: {} }),
      calls({
        id: 'sleep',
        name: 'execute',
        args: { command: `sleep 60; ${beside(200)}` },
      }),
      said('waiting'),
      said('read the notices'),
    ]);
    const { runtime } = runtimeWith(t, model);
    const events: string[] = [];
    runtime.bus.subscribe((event) => {
      events.push(JSON.stringify(event));
    });
    await runtime.harness.run('go');
    const jobs = runtime.jobs.list();
    assert.match(jobs[0]!.title, /^: x+ %LAB_TOKEN%$/);
    assert.equal(jobs[1]!.title, ': %LAB_TOKEN%; sleep 60');
    assert.equal(jobs[1]!.command, ': %LAB_TOKEN%; sleep 60');
    const content = (id: string) =>
      runtime.store
        .messages(runtime.session.id)
        .find((message) => message.tool_call_id === id)!.content;
    assert.match(
      content('sleep'),
      /^Blocked: .* %LAB_TOKEN%…`\. Nothing was run/,
    );
    await Promise.all(jobs.map((job) => runtime.jobs.stop(job.id, 'timeout')));
    await runtime.harness.run('and then?');

    const sent = JSON.stringify(model.requests);
    assert.match(sent, /You are polling background jobs/);
    assert.match(sent, /This is a background-job notice/);
    for (const [where, text] of Object.entries({
      'to the model': sent,
      'into the conversation': JSON.stringify(
        runtime.store.messages(runtime.session.id),
      ),
      'to the interface': events.join('\n') + JSON.stringify(jobs),
    }))
      assert.equal(text.includes(part), false, `a part of it went ${where}`);
  },
);

test(
  "a workflow script's command takes a secret the same way",
  posix,
  async (t) => {
    const model = new ScriptedModel([
      calls({
        id: 'w',
        name: 'workflow',
        args: {
          script: `export const meta = { name: 'token', description: 'one command', phases: [{ title: 'Run' }] }
return await execute(${JSON.stringify(`${ARGUMENTS}; ${KEEP} <<'EOF'\n\${secret:LAB_TOKEN}\nEOF`)})
`,
        },
      }),
      said('started'),
      said('read'),
    ]);
    const { runtime, workspace } = runtimeWith(t, model);
    await runtime.initialize();
    await runtime.harness.run('go');
    await until(() => existsSync(join(workspace, 'given.txt')));
    await until(() =>
      runtime.jobs.list().every((job) => job.status !== 'running'),
    );
    assert.equal(
      readFileSync(join(workspace, 'given.txt'), 'utf8'),
      `${SECRET}\n`,
    );
    assert.equal(listed(workspace).includes(SECRET), false);
  },
);

/** What the command starts last: it says who it is and takes no notice of a stop, so the shell above it ends first. */
const STUBBORN = `/bin/sh -c 'trap "" TERM; echo $$ > pid; while :; do sleep 0.05; done'`;
test(
  'a time limit and a stop end the whole tree of such a command, whichever way it is run',
  posix,
  async (t) => {
    const root = realpathSync(scratch(t));
    const sandbox = new Sandbox(root, join(root, 'data'));
    const jobs = new JobRegistry(sandbox);
    cleanup(t, () => jobs.close().then(() => {}));
    const owner = {
      sessionId: 'one',
      origin: { executionSessionId: 'one', secretNames: ['LAB_TOKEN'] },
    };
    const command = `echo begun; : '${SECRET}'; ${STUBBORN}; echo after`;
    const started = () => writtenPids(join(root, 'pid'))?.[0];
    const forget = () => rmSync(join(root, 'pid'), { force: true });
    // A command stopped this early may not have begun; one that has leaves nothing running
    const nothingLeft = async () => {
      const pid = started();
      if (pid !== undefined) await until(() => processGone(pid));
      forget();
    };

    const limited = await sandbox.execute(
      command,
      signal(),
      200,
      undefined,
      true,
    );
    assert.equal(limited.timed_out, true);
    assert.match(limited.output, /^(begun\n)?\nCommand timed out\.$/);
    assert.equal(limited.exit_code, 130);
    await nothingLeft();
    const late = await jobs.execute(command, owner, signal(), 0.2);
    assert.match(late.output, /^(begun\n)?\nCommand ended: timeout$/);
    assert.equal(late.exit_code, 130);
    await nothingLeft();

    const stop = new AbortController();
    const stopped = sandbox.execute(
      `${ARGUMENTS}; ${command}`,
      stop.signal,
      60000,
      undefined,
      true,
    );
    await until(() => started() !== undefined);
    assert.equal(listed(root).includes(SECRET), false);
    stop.abort(new Error('Interrupted'));
    assert.match(
      (await stopped).output,
      /^begun\n\nStopped: the user pressed esc/,
    );
    await nothingLeft();

    const job = await jobs.startShell(command, owner);
    await until(() => started() !== undefined);
    await jobs.stop(job.id);
    await nothingLeft();
    assert.equal(jobs.get(job.id)!.status, 'stopped');
  },
);

const need = confinementOrSkip();
test(
  "a member's bot hands a command with a secret over the same way inside its confinement",
  need,
  async (t) => {
    const scene = confinementScene(t);
    const sandbox = new Sandbox(scene.mine, join(scene.root, 'offload'));
    sandbox.confinement = scene.confinement;
    const jobs = new JobRegistry(sandbox);
    cleanup(t, () => jobs.close().then(() => {}));
    const wrapped: string[] = [];
    const wrap = scene.confinement.wrap.bind(scene.confinement);
    scene.confinement.wrap = (spec) => {
      wrapped.push(spec.args.join(' '));
      return wrap(spec);
    };
    const command = `${KEEP} <<'EOF'\n${SECRET}\nEOF\necho kept`;
    const direct = await sandbox.execute(
      command,
      signal(),
      20000,
      undefined,
      true,
    );
    assert.deepEqual([direct.output, direct.exit_code], ['kept\n', 0]);
    assert.equal(
      readFileSync(join(scene.mine, 'given.txt'), 'utf8'),
      `${SECRET}\n`,
    );
    const kept = await jobs.execute(
      `echo again; ${command}`,
      {
        sessionId: 'one',
        origin: { executionSessionId: 'one', secretNames: ['LAB_TOKEN'] },
      },
      signal(),
    );
    assert.deepEqual([kept.output, kept.exit_code], ['again\nkept\n', 0]);
    assert.equal(wrapped.length, 2);
    assert.equal(wrapped.join('\n').includes(SECRET), false);
  },
);

/** What a pack's script finds of itself, kept in a file: what it prints is shown without the value. */
const SELF = `import { writeFileSync } from 'node:fs';
import { spawnSync, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
if (process.send) { process.send(process.argv.slice(2)); process.exit(0); }
const { values } = parseArgs({ options: { token: { type: 'string' }, note: { type: 'string' } } });
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const forked = await new Promise((done) => fork(fileURLToPath(import.meta.url), ['a child']).on('message', done));
const thread = await new Promise((done, failed) => new Worker("require('node:worker_threads').parentPort.postMessage('alive')", { eval: true }).on('message', done).on('error', failed));
const own = process.platform === 'win32' ? '' : spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout;
writeFileSync('self.json', JSON.stringify({ values, stdin, forked, thread, own, main: import.meta.main, script: process.argv[1] === fileURLToPath(import.meta.url), count: process.argv.length, execArgv: process.execArgv }));
console.log('token ' + values.token);
process.exit(5);
`;
function selfPack(packs: string): void {
  const tools = join(packs, 'demo', 'tools');
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, 'self.mjs'), SELF);
}
function assertSelf(folder: string): void {
  const self = JSON.parse(readFileSync(join(folder, 'self.json'), 'utf8'));
  const { own, ...rest } = self;
  assert.deepEqual(rest, {
    values: { token: SECRET, note: 'two words "quoted" 中文' },
    stdin: 'given on standard input',
    forked: ['a child'],
    thread: 'alive',
    main: true,
    script: true,
    count: 6,
    execArgv: [],
  });
  assert.equal(own.includes(SECRET), false);
  if (process.platform !== 'win32') assert.match(own, /self\.mjs/);
}
const SCRIPT = {
  pack: 'demo',
  script: 'tools/self.mjs',
  args: ['--token', '%LAB_TOKEN%', '--note', 'two words "quoted" 中文'],
  stdin: 'given on standard input',
};

test("a pack's script gets a secret in its arguments, and its process does not show it", async (t) => {
  const model = new ScriptedModel([
    calls({ id: 'one', name: 'skill_run', args: SCRIPT }),
    said('done'),
  ]);
  const { runtime, workspace, packs } = runtimeWith(t, model);
  selfPack(packs);
  await runtime.harness.run('go');
  assertSelf(workspace);
  assert.equal(
    runtime.store
      .messages(runtime.session.id)
      .find((message) => message.tool_call_id === 'one')!.content,
    'token %LAB_TOKEN%\n\nExit code: 5',
  );

  // Without a job registry the script is started without a shell between
  const alone = scratch(t);
  const result = await runTool({
    ...SCRIPT,
    root: packs,
    cwd: alone,
    secrets: { LAB_TOKEN: SECRET },
  });
  assert.equal(result.exit_code, 5, result.stderr);
  assert.equal(result.stdout, 'token %LAB_TOKEN%\n');
  assertSelf(alone);
});
