// A workflow's run as the window gets it: a job of the background jobs, and where the run stands, phase by phase,
// with each agent's subagent record; and what the window's command to stop one agent, or the run, does to it. The real
// runtime and store, with a scripted model.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import type {
  RuntimeCommandName,
  RuntimeUpdate,
} from '../src/runtime-protocol.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import { saveSecret } from '../../../src/secrets.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
} from '../../../src/types.ts';
import { sessionJobs } from '../../workbench/src/model/jobs.ts';
import { jobRun, phaseAgents } from '../../workbench/src/model/workflows.ts';
import { patience } from './helpers/patience.mjs';

async function wait(check: () => boolean, description: string) {
  const end = Date.now() + patience(8000);
  while (!check()) {
    if (Date.now() > end) throw Error(`timed out: ${description}`);
    await delay(10);
  }
}
const assistant = (
  content: string,
  calls?: Message['tool_calls'],
): Message => ({
  id: randomUUID(),
  role: 'assistant',
  content,
  tool_calls: calls,
});

test("a workflow's run is a job of the background jobs, with its phases, its agents and their subagent records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'circle-core-desktop-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  await mkdir(join(workspace, '.git'));
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  // A rule in the person's file lets workflows start without a card
  await writeFile(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
    }),
  );
  const script = `export const meta = { name: 'pair', description: 'Two agents', phases: [{ title: 'Work' }] }
phase('Work', { total: 3 })
const both = await parallel([() => agent('quick task', { label: 'quick one' }), () => agent('slow task', { label: 'slow one' })])
return both
`;
  const asked = (request: ModelRequest, text: string) =>
    request.messages.some(
      (message) => message.role === 'user' && message.content === text,
    );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let turns = 0;
  const route = async (request: ModelRequest) => {
    if (asked(request, 'quick task'))
      return { message: assistant('quick done'), usage: emptyUsage() };
    if (asked(request, 'slow task')) {
      await Promise.race([
        held,
        new Promise((_, reject) =>
          request.signal.addEventListener(
            'abort',
            () => reject(new Error('stopped')),
            { once: true },
          ),
        ),
      ]);
      return { message: assistant('slow done'), usage: emptyUsage() };
    }
    turns++;
    return {
      message:
        turns === 1
          ? assistant('', [{ id: 'wf', name: 'workflow', args: { script } }])
          : assistant('it runs'),
      usage: emptyUsage(),
    };
  };
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model: new ScriptedModel(Array.from({ length: 8 }, () => route)),
    emit: () => {},
  });
  t.after(async () => {
    release();
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  // A conversation that has run no workflow says nothing of workflows
  assert.equal('workflows' in controller.snapshot(), false);
  const sessionId = controller.snapshot().activeSessionId;
  await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    payload: { text: 'go' },
    sessionId,
  });
  const run = () => controller.snapshot().workflows?.[0];
  await wait(
    () =>
      run()?.agents.some((agent) => agent.state === 'done') === true &&
      run()?.agents.some((agent) => agent.state === 'running') === true,
    'one agent done and one running',
  );
  const snapshot = controller.snapshot();
  const [record] = snapshot.workflows!;
  const job = snapshot.jobs.find((one) => one.workflow === record!.id)!;
  assert.deepEqual(
    [job.kind, job.title, job.state, job.id],
    ['agent', 'workflow pair', 'running', record!.jobId],
  );
  // It runs no command, so there is none to show and copy
  assert.equal('command' in job, false);
  // The jobs mode lists it, and finds its run
  assert.deepEqual(
    sessionJobs(sessionId, snapshot.jobs).running.map((one) => one.id),
    [job.id],
  );
  assert.equal(jobRun(job, snapshot.workflows), record);
  assert.equal(typeof job.since, 'number');
  assert.deepEqual(
    [record!.name, record!.status, record!.phase, record!.done, record!.total],
    ['pair', 'running', 'Work', 1, 3],
  );
  assert.deepEqual(record!.phases, [
    {
      title: 'Work',
      total: 3,
      running: 1,
      waiting: 0,
      done: 1,
      failed: 0,
      stopped: 0,
    },
  ]);
  // The agent still running leads its phase; each agent's record is a subagent of this conversation
  assert.deepEqual(
    phaseAgents(record!, 'Work').map((agent) => [agent.label, agent.state]),
    [
      ['slow one', 'running'],
      ['quick one', 'done'],
    ],
  );
  for (const agent of record!.agents) {
    const subagent = snapshot.agents.find((one) => one.id === agent.agentId);
    assert(subagent, `${agent.label} has a subagent record`);
    assert.equal(subagent.sessionId, sessionId);
    // What it is in the run, for the lists of subagents
    assert.deepEqual(subagent.workflow, {
      run: record!.id,
      name: 'pair',
      phase: 'Work',
      label: agent.label,
      index: agent.index,
      attempt: 1,
    });
    assert.match(agent.elapsed ?? '', /^\d+s$/);
    // The window counts the time of what is at work from its start
    assert.equal(agent.since !== undefined, agent.state === 'running');
  }
  assert.equal(
    record!.agents.find((agent) => agent.label === 'quick one')!.result,
    'quick done',
  );
  release();
  // The job is settled a moment after its run
  await wait(
    () =>
      run()?.status === 'done' &&
      sessionJobs(sessionId, controller.snapshot().jobs).ended.some(
        (one) => one.id === job.id,
      ),
    'the run and its job end',
  );
  const ended = controller.snapshot();
  assert.deepEqual([run()!.done, run()!.total], [2, 3]);
  // Ended, the job keeps its row and its run
  const kept = sessionJobs(sessionId, ended.jobs).ended.find(
    (one) => one.id === job.id,
  )!;
  assert.equal(kept.state, 'completed');
  assert.equal(jobRun(kept, ended.workflows)?.status, 'done');
});

test("each record of a workflow's agent says its run, phase and label: a second send, every attempt, after the application starts again and in a relaunch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'circle-core-desktop-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  await mkdir(join(workspace, '.git'));
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  await writeFile(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
    }),
  );
  const script = `export const meta = { name: 'sends', description: 'Sends', phases: [{ title: 'Write' }] }
phase('Write')
await agent('write it', { label: 'write', agentType: 'explore' })
await agent('write it again', { label: 'write', agentType: 'explore' })
return await agent('answer late', { label: 'late', phase: 'Check', agentType: 'explore', stallMs: 60 })
`;
  let turns = 0;
  let late = 0;
  let first = '';
  const route = async (request: ModelRequest) => {
    const asked = request.messages.find(
      (message) => message.role === 'user',
    )?.content;
    if (asked === 'write it' || asked === 'write it again')
      return { message: assistant('written'), usage: emptyUsage() };
    if (asked === 'answer late') {
      // Its first attempt says nothing until the run gives up on it
      if (++late === 1)
        await new Promise((_, reject) =>
          request.signal.addEventListener(
            'abort',
            () => reject(new Error('stopped')),
            { once: true },
          ),
        );
      return { message: assistant('at last'), usage: emptyUsage() };
    }
    turns++;
    return {
      message:
        turns === 1
          ? assistant('', [{ id: 'wf', name: 'workflow', args: { script } }])
          : request.messages.at(-1)?.content === 'again'
            ? assistant('', [
                {
                  id: 'wf-again',
                  name: 'workflow',
                  args: { resume_from_run_id: first },
                },
              ])
            : assistant('it runs'),
      usage: emptyUsage(),
    };
  };
  const start = () =>
    new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: new ScriptedModel(Array.from({ length: 16 }, () => route)),
      emit: () => {},
    });
  let controller = start();
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  const sessionId = controller.snapshot().activeSessionId;
  await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    payload: { text: 'go' },
    sessionId,
  });
  const run = () => controller.snapshot().workflows?.[0];
  await wait(() => run()?.status === 'done', 'the run ends');
  const known = () =>
    controller
      .snapshot()
      .agents.filter((agent) => agent.sessionId === sessionId)
      .map(({ workflow }) => {
        assert(workflow, 'a record says what it is');
        return workflow;
      })
      .sort(
        (one, other) =>
          one.phase.localeCompare(other.phase) ||
          (one.place ?? 0) - (other.place ?? 0) ||
          one.attempt - other.attempt,
      );
  first = run()!.id;
  const of = { run: first, name: 'sends' };
  const expected = [
    { ...of, phase: 'Check', label: 'late', index: 2, attempt: 1 },
    { ...of, phase: 'Check', label: 'late', index: 2, attempt: 2 },
    { ...of, phase: 'Write', label: 'write', index: 0, place: 1, attempt: 1 },
    { ...of, phase: 'Write', label: 'write', index: 1, place: 2, attempt: 1 },
  ];
  assert.deepEqual(known(), expected);
  await wait(
    () =>
      controller.snapshot().sessions.find((one) => one.id === sessionId)
        ?.state === 'idle',
    'the turn the run started ends',
  );
  await controller.close();
  // Started again, the run has no job and no row any more; its agents still say where they belong
  controller = start();
  if (controller.snapshot().activeSessionId !== sessionId)
    await controller.dispatch({
      id: randomUUID(),
      name: 'select-session',
      payload: { id: sessionId },
    });
  assert.equal(controller.snapshot().activeSessionId, sessionId);
  assert.equal('workflows' in controller.snapshot(), false);
  assert.deepEqual(known(), expected);
  // Relaunched, a run hands back what they returned: each stays with the run it worked in
  await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    payload: { text: 'again' },
    sessionId,
  });
  await wait(() => run()?.status === 'done', 'the relaunch ends');
  assert.notEqual(run()!.id, first);
  assert.deepEqual(
    run()!.agents.map((agent) => [agent.state, !!agent.agentId]),
    [
      ['cached', true],
      ['cached', true],
      ['cached', true],
    ],
  );
  assert.deepEqual(known(), expected);
});

type Reply = (request: ModelRequest) => Promise<Message>;
/** A row of a run, or an agent's record, as every list names it: its label, and which send of that label it is. */
const named = ({ label, place }: { label: string; place?: number }) =>
  place ? `${label} #${place}` : label;
/**
 * A conversation that runs a workflow with `script`. A subagent's model answers by the prompt it was sent: what `models`
 * has for it, or `<prompt> done` once `open` is called. `calls` are made beside the call that starts the workflow, `rules`
 * stand beside the one that lets it start, and `before` gets the folders before the application starts. The prompt `again`
 * relaunches the run. `snapshot`, `run` and `job` read what the controller published last.
 */
async function conversation(
  t: TestContext,
  script: string,
  {
    models = {},
    calls = [],
    rules = [],
    before,
  }: {
    models?: Partial<Record<string, Reply>>;
    calls?: NonNullable<Message['tool_calls']>;
    rules?: { tool: string; pattern: string; effect: 'allow' | 'deny' }[];
    before?: (at: { home: string; workspace: string }) => void | Promise<void>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'circle-core-desktop-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  await mkdir(join(workspace, '.git'));
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  await writeFile(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }, ...rules],
    }),
  );
  await before?.({ home, workspace });
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const answer: Reply = async (request) => {
    const prompt = request.messages.find(
      (message) => message.role === 'user',
    )!.content;
    if (prompt === 'go') {
      // The notice of a run that was stopped comes after what the person sent next
      const last = request.messages.findLast((message) => !message.internal)!;
      if (last.content === 'go')
        return assistant('', [
          { id: 'wf', name: 'workflow', args: { script } },
          ...calls,
        ]);
      if (last.content === 'again')
        return assistant('', [
          {
            id: 'wf-again',
            name: 'workflow',
            args: { resume_from_run_id: run().id },
          },
        ]);
      return assistant('it runs');
    }
    if (models[prompt]) return models[prompt](request);
    await Promise.race([
      opened,
      new Promise((_, reject) =>
        request.signal.addEventListener(
          'abort',
          () => reject(new Error('stopped')),
          { once: true },
        ),
      ),
    ]);
    return assistant(`${prompt} done`);
  };
  const published: RuntimeUpdate[] = [];
  const start = () =>
    new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: new ScriptedModel(
        Array.from({ length: 16 }, () => async (request: ModelRequest) => ({
          message: await answer(request),
          usage: emptyUsage(),
        })),
      ),
      emit: (update) => published.push(update),
    });
  let controller = start();
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  const sessionId = controller.snapshot().activeSessionId;
  const call = (name: RuntimeCommandName, payload: Record<string, unknown>) =>
    controller.dispatch({ id: randomUUID(), name, payload, sessionId });
  await call('prompt', { text: 'go' });
  const snapshot = () => published.at(-1)!.snapshot;
  await wait(() => !!snapshot().workflows, 'the run starts');
  const run = () => snapshot().workflows![0]!;
  const job = () => snapshot().jobs.find((one) => one.id === run().jobId)!;
  return {
    sessionId,
    workspace,
    published,
    snapshot,
    run,
    job,
    open,
    call,
    /** Closes the application and starts it again on the same data: what it shows then. */
    restart: async () => {
      await controller.close();
      controller = start();
      return controller.snapshot();
    },
    /** The name of each row of the run, then the one its agent's record has; a command has no record. */
    names: () =>
      run().agents.map((row) =>
        [
          row,
          ...snapshot()
            .agents.filter((agent) => agent.id === row.agentId)
            .map((agent) => agent.workflow!),
        ].map(named),
      ),
    /** Sends what the window sends to stop a job, the run's when no other is named. */
    stop: (payload: Record<string, unknown> = {}, id = run().jobId) =>
      call('stop-job', { id, ...payload }),
    /** Waits until the rows of the run stand as said, the first one first. */
    until: (...states: string[]) =>
      wait(
        () =>
          run()
            .agents.map((agent) => agent.state)
            .join() === states.join(),
        `the agents are ${states.join(' and ')}`,
      ),
    /** Waits until the run's job has ended, whatever it ended as. */
    ended: () => wait(() => !!job().endedAt, 'the run ends'),
  };
}
/** `conversation` with a workflow of two agents in one phase, `first` and `second`: 0 and 1 in the run. */
const pair = (
  t: TestContext,
  models?: Partial<Record<string, Reply>>,
  calls?: NonNullable<Message['tool_calls']>,
) =>
  conversation(
    t,
    // With parallel() a call that is rejected would read as null too; here it fails the run
    `export const meta = { name: 'pair', description: 'Two agents', phases: [{ title: 'Work' }] }
phase('Work')
const [first, second] = await Promise.all([agent('first'), agent('second')])
log(\`first gave \${first}, second gave \${second}\`)
`,
    { models, calls },
  );

test('stopping one agent of a run stops that one alone: the run and its other agent go on, and the script gets null for the one that was stopped', async (t) => {
  const f = await pair(t);
  await f.until('running', 'running');
  assert.equal((await f.stop({ agent: 0 })).ok, true);
  await f.until('stopped', 'running');
  assert.deepEqual([f.run().status, f.job().state], ['running', 'running']);
  // The other one can still finish, and with it the run
  f.open();
  await f.ended();
  assert.equal(f.job().state, 'completed');
  assert.deepEqual(
    f.run().agents.map((agent) => [agent.label, agent.state, agent.result]),
    [
      ['first', 'stopped', undefined],
      ['second', 'done', 'second done'],
    ],
  );
  assert.match(f.job().output, /^first gave null, second gave second done$/m);
  // The window was never told that the job itself is stopping
  assert.equal(
    f.published.some(({ snapshot }) =>
      snapshot.jobs.some(
        (job) => job.stopRequested || job.state === 'stopping',
      ),
    ),
    false,
  );
});

test('a phase counts an agent that was stopped apart from one that failed', async (t) => {
  const f = await pair(t, {
    first: async () => {
      throw Object.assign(new Error('the endpoint failed'), { status: 400 });
    },
  });
  const work = { title: 'Work', total: 2, waiting: 0, done: 0 };
  await f.until('failed', 'running');
  assert.deepEqual(f.run().phases, [
    { ...work, running: 1, failed: 1, stopped: 0 },
  ]);
  assert.equal((await f.stop({ agent: 1 })).ok, true);
  await f.until('failed', 'stopped');
  assert.deepEqual(f.run().phases, [
    { ...work, running: 0, failed: 1, stopped: 1 },
  ]);
});

test("stopping an agent that waits for an approval withdraws its request and leaves the other agent's", async (t) => {
  const writes =
    (path: string): Reply =>
    async (request) =>
      request.messages.at(-1)!.role === 'tool'
        ? assistant('written')
        : assistant('', [
            {
              id: 'write',
              name: 'write_file',
              args: { file_path: path, content: 'text' },
            },
          ]);
  const f = await pair(t, {
    first: writes('first.txt'),
    second: writes('second.txt'),
  });
  const requests = () =>
    f
      .snapshot()
      .interactions.map((request) => [request.target, request.status])
      .sort();
  await wait(() => requests().length === 2, 'both agents ask');
  assert.deepEqual(requests(), [
    ['first.txt', 'pending'],
    ['second.txt', 'pending'],
  ]);
  assert.equal((await f.stop({ agent: 0 })).ok, true);
  await f.until('stopped', 'running');
  assert.deepEqual(requests(), [['second.txt', 'pending']]);
  // Withdrawn, the request was not answered: nothing is written
  assert.equal(existsSync(join(f.workspace, 'first.txt')), false);
});

test('stopping an agent that has ended succeeds and changes nothing', async (t) => {
  const f = await pair(t, { first: async () => assistant('first done') });
  await f.until('done', 'running');
  const [ended] = f.run().agents;
  assert.equal((await f.stop({ agent: 0 })).ok, true);
  f.open();
  await f.ended();
  assert.deepEqual(f.run().agents[0], ended);
  assert.deepEqual(
    [f.job().state, f.job().stopRequested],
    ['completed', false],
  );
  assert.match(
    f.job().output,
    /^first gave first done, second gave second done$/m,
  );
});

test('stopping an agent by a number the run does not have is refused, and the run goes on', async (t) => {
  const f = await pair(t);
  await f.until('running', 'running');
  for (const agent of [2, -1, '0', null]) {
    const { ok, error } = await f.stop({ agent });
    assert.deepEqual(
      [agent, ok, error],
      [agent, false, 'subagent not found in this workflow'],
    );
  }
  // A stopped agent's row changes only after the reply, so it is what the script gets that says none was stopped
  f.open();
  await f.ended();
  assert.deepEqual(
    [f.job().state, f.job().stopRequested],
    ['completed', false],
  );
  assert.match(
    f.job().output,
    /^first gave first done, second gave second done$/m,
  );
});

test('stopping an agent of a job that is no workflow is refused, and neither that job nor the run beside it stops', async (t) => {
  const f = await pair(t, {}, [
    {
      id: 'aside',
      name: 'task',
      args: {
        description: 'aside',
        subagent_type: 'explore',
        background: true,
      },
    },
  ]);
  await f.until('running', 'running');
  const aside = () => f.snapshot().jobs.find((job) => !job.workflow);
  await wait(() => aside()?.state === 'running', 'the subagent is a job');
  const { ok, error } = await f.stop({ agent: 0 }, aside()!.id);
  assert.deepEqual([ok, error], [false, 'subagent not found in this workflow']);
  f.open();
  await f.ended();
  await wait(() => !!aside()!.endedAt, 'the subagent ends');
  assert.deepEqual(
    [aside()!, f.job()].map((job) => [job.state, job.stopRequested]),
    [
      ['completed', false],
      ['completed', false],
    ],
  );
  assert.match(
    f.job().output,
    /^first gave first done, second gave second done$/m,
  );
});

test('stopping the job of a run without naming an agent stops the run and every agent of it', async (t) => {
  const f = await pair(t);
  await f.until('running', 'running');
  assert.equal((await f.stop()).ok, true);
  await f.ended();
  assert.deepEqual(
    [f.run().status, f.job().state, f.job().stopRequested],
    ['stopped', 'cancelled', true],
  );
  assert.deepEqual(f.run().phases, [
    {
      title: 'Work',
      total: 2,
      running: 0,
      waiting: 0,
      done: 0,
      failed: 0,
      stopped: 2,
    },
  ]);
});

test('two sends of the same work have the same numbers in their rows and in their records, also in a relaunch that hands one of them back', async (t) => {
  const f = await conversation(
    t,
    `export const meta = { name: 'sends', description: 'Two sends', phases: [{ title: 'Write' }] }
phase('Write')
await Promise.all([agent('first', { label: 'write' }), agent('second', { label: 'write' })])
`,
    { models: { second: async () => assistant('second done') } },
  );
  const both = [
    ['write #1', 'write #1'],
    ['write #2', 'write #2'],
  ];
  await f.until('running', 'done');
  assert.deepEqual(f.names(), both);
  await f.stop();
  await f.ended();
  await f.call('prompt', { text: 'again' });
  // Only the first one is started again; the saved result has the record of the run that was stopped
  await f.until('running', 'cached');
  assert.deepEqual(f.names(), both);
});

test('a command and an agent under one label in a phase are numbered while both are listed, in the record as in the row, and the agent has no number once the command has ended', async (t) => {
  const f = await conversation(
    t,
    `export const meta = { name: 'build', description: 'A command and an agent', phases: [{ title: 'Build' }] }
phase('Build')
await Promise.all([
  execute(${JSON.stringify(`"${process.execPath}" gate.mjs`)}, { label: 'build' }),
  agent('first', { label: 'build' }),
])
`,
    {
      rules: [{ tool: 'execute', pattern: '*', effect: 'allow' }],
      // The command ends once the test makes a file named gate
      before: ({ workspace }) =>
        writeFile(
          join(workspace, 'gate.mjs'),
          `import { existsSync } from 'node:fs';
const timer = setInterval(() => existsSync('gate') && clearInterval(timer), 20);
`,
        ),
    },
  );
  await f.until('running', 'running');
  assert.deepEqual(f.names(), [['build #1'], ['build #2', 'build #2']]);
  await writeFile(join(f.workspace, 'gate'), '');
  // A command that has ended is no row any more
  await f.until('running');
  assert.deepEqual(f.names(), [['build', 'build']]);
});

test("a saved secret's value in a label and in a phase's title reads as its name in the run's rows, its phases and its current phase", async (t) => {
  const value = 'q9z8x7w6v5';
  const f = await conversation(
    t,
    `export const meta = { name: 'hosts', description: 'Hosts', phases: [{ title: 'Check ${value}' }] }
phase('Check ${value}')
await agent('first', { label: 'host ${value}' })
`,
    { before: ({ home }) => saveSecret(home, 'LAB_HOST', value) },
  );
  await f.until('running');
  const run = f.run();
  const title = 'Check %LAB_HOST%';
  assert.equal(run.phase, title);
  assert.deepEqual(
    run.phases.map((phase) => phase.title),
    [title],
  );
  // The row is listed under that phase
  assert.deepEqual(phaseAgents(run, title), run.agents);
  assert.deepEqual(f.names(), [['host %LAB_HOST%', 'host %LAB_HOST%']]);
  assert.equal(JSON.stringify(run).includes(value), false);
});

test('a label with a NUL character, as text read in the wrong encoding has, leaves every other name of the run where it belongs', async (t) => {
  const f = await conversation(
    t,
    `export const meta = { name: 'names', description: 'Names', phases: [{ title: 'Write' }, { title: 'Check' }] }
await parallel([
  () => agent('first', { label: 'a.ts\\0b.ts', phase: 'Write' }),
  () => agent('second', { label: 'summary', phase: 'Check' }),
])
`,
  );
  await f.until('running', 'running');
  const run = f.run();
  assert.deepEqual(
    run.phases.map((phase) => [
      phase.title,
      ...phaseAgents(run, phase.title).map((agent) => agent.label),
    ]),
    [
      ['Write', 'a.tsb.ts'],
      ['Check', 'summary'],
    ],
  );
  assert.deepEqual(f.names(), [
    ['a.tsb.ts', 'a.tsb.ts'],
    ['summary', 'summary'],
  ]);
});

/** An ended run of a refused command and two agents under one label: they are rows 1 to 3, and the agents were started as 1 and 2. */
async function refused(t: TestContext) {
  const f = await conversation(
    t,
    `export const meta = { name: 'sends', description: 'Sends', phases: [{ title: 'Write' }] }
phase('Write')
await execute('refused', { label: 'write' }).catch(() => {})
await agent('first', { label: 'write' })
await agent('second', { label: 'write' })
`,
    { rules: [{ tool: 'execute', pattern: 'refused', effect: 'deny' }] },
  );
  f.open();
  await f.ended();
  assert.deepEqual(f.names(), [
    ['write #1'],
    ['write #2', 'write #2'],
    ['write #3', 'write #3'],
  ]);
  return f;
}
/** The records of a conversation's agents, in the order the run started them. */
const recordsOf = (snapshot: RuntimeUpdate['snapshot'], sessionId: string) =>
  snapshot.agents
    .filter((agent) => agent.sessionId === sessionId)
    .sort(
      (one, other) => (one.workflow?.index ?? 0) - (other.workflow?.index ?? 0),
    );

test('an agent whose run has no job any more has the number it was started with', async (t) => {
  const f = await refused(t);
  const snapshot = await f.restart();
  assert.equal('workflows' in snapshot, false);
  assert.deepEqual(
    recordsOf(snapshot, f.sessionId).map((agent) => named(agent.workflow!)),
    ['write #1', 'write #2'],
  );
});

test("a clone of the conversation has the run's agents as they were started, and the original's rows and records stay as they were", async (t) => {
  const f = await refused(t);
  const before = f.snapshot();
  const { data } = await f.call('clone', {});
  const clone = (data as { sessionId: string }).sessionId;
  const after = f.snapshot();
  assert.deepEqual(after.workflows, before.workflows);
  assert.deepEqual(
    recordsOf(after, f.sessionId),
    recordsOf(before, f.sessionId),
  );
  // The run has no job in the clone
  assert.deepEqual(
    recordsOf(after, clone).map((agent) => agent.workflow),
    [1, 2].map((send) => ({
      run: f.run().id,
      name: 'sends',
      phase: 'Write',
      label: 'write',
      index: send,
      place: send,
      attempt: 1,
    })),
  );
});
