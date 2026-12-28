// `/goal` as the prompt of `circle -p`: the real runtime with a scripted model. What is checked is
// the exit code, the two streams, the requests the model got and the goal that is saved.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { HeadlessProgress, runLine, runPrint } from '../src/headless.js';
import { ScriptedModel } from '../src/testing.js';
import { Watch } from '../src/watch.js';
import { defaultSettings } from '../src/settings.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, follow, scratch, isolatedRuntimeOptions } from './helpers.js';

type Replies = ConstructorParameters<typeof ScriptedModel>[0];
const reply = (content: string, tokens = 2) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});
const verdict = (status: string, reason: string) =>
  reply(JSON.stringify({ status, reason }));
/** One `circle -p` in `home`: another call with `session` is the next one, with `--session`. */
function printer(t: TestContext, home = scratch(t), session?: string) {
  const script: NonNullable<Replies> = [];
  const model = new ScriptedModel(script);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: home,
      home,
      settings: defaultSettings(),
      model,
      headless: true,
      ...(session ? { session } : {}),
    }),
  );
  cleanup(t, () => runtime.close());
  return {
    runtime,
    model,
    home,
    id: runtime.session.id,
    saved: () => runtime.store.goal(runtime.session.id),
    asked: () => model.requests.map((r) => r.messages.at(-1)!.content),
    when: follow(runtime, model),
    print: async (
      replies: Replies,
      prompts: string[],
      options: { json?: boolean; verbose?: boolean } = {},
    ) => {
      script.push(...(replies ?? []));
      const out: string[] = [];
      const err: string[] = [];
      const catchText = (name: 'stdout' | 'stderr', into: string[]) => {
        const real = process[name].write.bind(process[name]);
        return t.mock.method(process[name], 'write', ((
          chunk: unknown,
          ...rest: never[]
        ) => {
          // What the test runner itself writes is not a string
          if (typeof chunk !== 'string') return real(chunk as never, ...rest);
          into.push(chunk);
          return true;
        }) as never);
      };
      const mocks = [catchText('stdout', out), catchText('stderr', err)];
      try {
        const code = await runPrint(runtime, prompts, {
          json: options.json,
          progress: new HeadlessProgress(options.verbose, false, (line) =>
            err.push(line + '\n'),
          ),
        });
        return { code, stdout: out.join(''), stderr: err.join('') };
      } finally {
        for (const mock of mocks) mock.mock.restore();
      }
    },
  };
}
test('jobs that never end pause the goal after the wait of print mode, once no turn looks at them', async (t) => {
  for (const [name, value] of [
    ['CIRCLE_GOAL_CHECKIN_MINUTES', '0'],
    ['CIRCLE_JOB_WAIT', '0.2'],
  ] as const) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const p = printer(t);
  const ran = await p.print(
    [
      () => {
        p.runtime.jobs.startWatch(
          new Watch('dev server', () => null, { interval_s: 0.01 }),
          { sessionId: p.id, startedBy: 'model' },
        );
        return Promise.resolve(reply('the server runs'));
      },
      verdict('wait', 'the server has to answer first'),
    ],
    ['/goal start the server'],
  );
  assert.deepEqual(ran, {
    code: 1,
    stdout: 'the server runs\n',
    stderr: '✖ goal paused · its background jobs did not end\n',
  });
  assert.equal(p.model.requests.length, 2);
});

test('line mode answers a command with Chinese right after it as the same with a space', async (t) => {
  const p = printer(t);
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  t.after(() => Object.defineProperty(process, 'stdin', stdin));
  const answers: string[] = [];
  for (const lines of [
    ['/goal 把测试修好', '/loop 每5分钟看一次'],
    ['/goal把测试修好', '/loop每5分钟看一次'],
  ]) {
    Object.defineProperty(process, 'stdin', {
      value: Readable.from(lines.map((line) => line + '\n')),
      configurable: true,
    });
    const said: string[] = [];
    const write = t.mock.method(process.stderr, 'write', (text: string) => {
      said.push(text);
      return true;
    });
    await runLine(p.runtime, {}).finally(() => write.mock.restore());
    answers.push(said.join(''));
  }
  assert.match(answers[0]!, /A goal works in[^]*This command works in/);
  assert.equal(answers[1], answers[0]);
  assert.equal(p.model.requests.length, 0);
});
