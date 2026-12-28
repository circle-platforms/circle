import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { Harness } from '../src/harness.js';
import { titleConversation } from '../src/session_title.js';
import { AgentRuntime, type RuntimeOptions } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import {
  readAgentOrigin,
  readJournal,
  readRunRecord,
  schemaContradiction,
  workflowSummary,
  type WorkflowRunView,
} from '../src/workflows.js';
import { saveSecret } from '../src/secrets.js';
import { approvalRequest } from '../src/tui/approval_preview.js';
import { mcpStub } from './mcp-stub.js';
import {
  askedBy,
  cleanup,
  isolatedRuntimeOptions,
  modelByAsker,
  scratch,
  until,
  type AskerReply,
} from './helpers.js';

// Workflows as the model starts them: each agent() a subagent on task's path, the result as a notice, the
// approval by mode, the limits, the stall restarts and the replay of a relaunched run

const reply = (
  content: string,
  calls: Message['tool_calls'] = [],
): ModelResponse => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
  },
  usage: emptyUsage(),
});
const workflowCall = (id: string, args: Record<string, unknown>) =>
  reply('', [{ id, name: 'workflow', args }]);
const structured = (id: string, args: Record<string, unknown>) =>
  reply('', [{ id, name: 'structured_output', args }]);
/** A reply that waits until `gate` opens, or until its request is stopped. */
const after =
  (gate: Promise<unknown>, response: ModelResponse): AskerReply =>
  (request) =>
    new Promise<ModelResponse>((resolve, reject) => {
      void gate.then(() => resolve(response));
      request.signal.addEventListener(
        'abort',
        () => reject(request.signal.reason ?? new Error('aborted')),
        { once: true },
      );
    });
/** A reply that never comes: the request waits until it is aborted. */
const hang: AskerReply = (request: ModelRequest) =>
  new Promise<ModelResponse>((_, reject) => {
    request.signal.addEventListener(
      'abort',
      () => reject(request.signal.reason ?? new Error('aborted')),
      { once: true },
    );
  });
function deferred(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
const META = (name: string, phases: string[] = []) =>
  `export const meta = { name: '${name}', description: 'Run ${name}', phases: ${JSON.stringify(phases.map((title) => ({ title })))} }\n`;

/** Home, workspace, user home and pack folder, none of them the person's own. */
function folders(t: Parameters<typeof scratch>[0]) {
  const root = realpathSync(scratch(t));
  const paths = {
    root,
    home: join(root, 'home'),
    workspace: join(root, 'workspace'),
    userHome: join(root, 'user'),
    packs: join(root, 'packs'),
  };
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
  return paths;
}
function runtimeFor(
  t: Parameters<typeof scratch>[0],
  paths: ReturnType<typeof folders>,
  model: ScriptedModel,
  options: Partial<RuntimeOptions> & { yolo?: boolean } = {},
) {
  const { yolo = true, ...rest } = options;
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: paths.home,
      workspace: paths.workspace,
      userHome: paths.userHome,
      localSkillsRoot: paths.packs,
      settings: defaultSettings(),
      model,
      ...rest,
    }),
  );
  cleanup(t, () => runtime.close());
  if (yolo) runtime.policy.setYolo(runtime.session.id, true);
  return runtime;
}
/** The result a session's tool call got. */
const resultOf = (runtime: AgentRuntime, id: string, sessionId?: string) =>
  runtime.store
    .messages(sessionId ?? runtime.session.id)
    .find((message) => message.tool_call_id === id)?.content ?? '';
/** The run a workflow call started, and its job, from the call's result. */
function started(runtime: AgentRuntime, callId: string) {
  const text = resultOf(runtime, callId);
  const run = /as run (w[0-9a-f]{8})/.exec(text)?.[1];
  const job = /In background: (j\d+) /.exec(text)?.[1];
  assert.ok(run && job, text);
  return { run, job };
}
async function finished(runtime: AgentRuntime, job: string) {
  await until(() => runtime.jobs.get(job)?.status !== 'running', {
    timeout: 20_000,
    label: () =>
      `${job} to end: ${JSON.stringify(runtime.workflowRunViews()[0]?.agents)}`,
  });
  return runtime.jobs.get(job)!;
}
const requestsOf = (model: ScriptedModel, key: string) =>
  model.requests.filter((request) => askedBy(request, key));
/** A script that appends one JSON line per run of what it was told. */
function recorder(dir: string, name: string, line: string): string {
  const script = join(dir, `${name}.mjs`);
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs';
const input = (() => { try { return JSON.parse(readFileSync(0, 'utf8')); } catch { return {}; } })();
appendFileSync(${JSON.stringify(join(dir, `${name}.jsonl`))}, JSON.stringify(${line}) + '\\n');
`,
  );
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
}
const lines = (dir: string, name: string) =>
  readFileSync(join(dir, `${name}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
/** An environment variable a test sets as it goes, and leaves as it found it. */
function envFor(t: Parameters<typeof scratch>[0], name: string) {
  const saved = process.env[name];
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
  return (value: string): void => {
    process.env[name] = value;
  };
}
function commandFiles(workspace: string): void {
  writeFileSync(
    join(workspace, 'emit.mjs'),
    "const [text, code = '0'] = process.argv.slice(2);\nprocess.stdout.write(text);\nprocess.exit(Number(code));\n",
  );
  writeFileSync(
    join(workspace, 'note.mjs'),
    "import { appendFileSync } from 'node:fs';\nconst [file, line, text = ''] = process.argv.slice(2);\nappendFileSync(file, line + '\\n');\nprocess.stdout.write(text);\n",
  );
}
const noticeResult = (notice: string): unknown => {
  const text = notice.slice(notice.indexOf('Result:\n') + 8);
  for (
    let end = text.indexOf('\n}');
    end >= 0;
    end = text.indexOf('\n}', end + 1)
  ) {
    try {
      return JSON.parse(text.slice(0, end + 2));
    } catch {}
  }
  throw new Error(`no result in ${notice}`);
};

test('a workflow starts in the background, its agents run as subagents on the path task takes, and its result reaches the next model request', async (t) => {
  const paths = folders(t);
  // The conversation's hooks hear each agent start, with its type
  const heard = recorder(
    paths.root,
    'hook',
    `{ event: input.hook_event_name, agent_type: input.agent_type ?? null, session_id: input.session_id }`,
  );
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        SubagentStart: [{ hooks: [{ type: 'command', command: heard }] }],
      },
    }),
  );
  const script =
    META('two-readers', ['Read']) +
    `phase('Read')
const [first, second] = await parallel([
  () => agent('read the first file'),
  () => agent('read the second file', { agentType: 'explore', label: 'second' }),
])
log('both read')
return { first, second }
`;
  const gate = deferred();
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('It runs in the background.'),
      (request) => {
        // The notice the run's end left is in front of the model, with the result whole
        const notice = request.messages.at(-1)!.content;
        assert.match(notice, /^<system-reminder data-source="circle-jobs">/);
        assert.match(notice, /workflow two-readers/);
        assert.match(
          notice,
          /Result:\n\{\n {2}"first": "first read",\n {2}"second": "second read"\n\}/,
        );
        // Both handed back a result, so nothing is said of agents that did not
        assert.doesNotMatch(notice, /without/);
        return reply('Both files were read.');
      },
    ],
    'read the first file': [after(gate.promise, reply('first read'))],
    'read the second file': [after(gate.promise, reply('second read'))],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  // The tool is offered to the conversation with its words and the API
  const offered = model;
  const result = await runtime.harness.run('go');
  assert.equal(result.answer, 'It runs in the background.');
  const { run, job } = started(runtime, 'w1');
  // The call came back while its agents still worked
  assert.equal(runtime.jobs.get(job)!.status, 'running');
  assert.match(
    resultOf(runtime, 'w1'),
    new RegExp(
      `^Workflow two-readers started as run ${run}\\. Phases: Read\\.\\nScript: /workflow_runs/${run}/script\\.js\\.`,
    ),
  );
  const tool = offered.requests[0]!.tools.find(
    (item) => item.name === 'workflow',
  )!;
  assert.match(tool.description, /^Run a workflow: a JavaScript script/);
  gate.open();
  const ended = await finished(runtime, job);
  assert.equal(ended.status, 'done');
  assert.deepEqual(ended.workflow?.name, 'two-readers');

  // Each agent was a subagent of the conversation: a session of its own, its prompt its first message
  const conversation = runtime.session.id;
  const children = runtime.store.children(conversation);
  assert.deepEqual(children.map((child) => child.title).sort(), [
    'explore: read the second file',
    'workflow: read the first file',
  ]);
  const first = requestsOf(model, 'read the first file')[0]!;
  assert.match(first.system, /^You are a workflow agent: a script started you/);
  const firstTools = first.tools.map((item) => item.name);
  // It may start subagents of its own, and never a workflow or a question
  assert.ok(firstTools.includes('task'));
  for (const name of [
    'workflow',
    'question',
    'plan_enter',
    'structured_output',
  ])
    assert.ok(!firstTools.includes(name), name);
  // agentType gives the subagent that type's prompt and tools, as task does
  const second = requestsOf(model, 'read the second file')[0]!;
  assert.doesNotMatch(second.system, /^You are a workflow agent/);
  assert.ok(!second.tools.some((item) => item.name === 'write_file'));
  assert.deepEqual(
    lines(paths.root, 'hook')
      .map(
        (line) =>
          `${line.event} ${line.agent_type} ${line.session_id === conversation}`,
      )
      .sort(),
    ['SubagentStart explore true', 'SubagentStart workflow true'],
  );

  // The run's folder keeps its script and its journal; the view says how it went
  const folder = join(runtime.workflowRunsFolder, run);
  assert.equal(readFileSync(join(folder, 'script.js'), 'utf8'), script);
  // Both started before either ended, as the gate held them
  const journal = readJournal(join(folder, 'journal.jsonl')).map(
    (event) => `${event.t} ${event.i}`,
  );
  assert.deepEqual(journal.slice(0, 2), ['start 0', 'start 1']);
  assert.deepEqual(journal.slice(2).sort(), ['end 0', 'end 1']);
  const [view] = runtime.workflowRunViews();
  assert.equal(view!.status, 'done');
  assert.deepEqual(view!.logs, ['both read']);
  assert.deepEqual(
    view!.agents.map((agent) => [agent.label, agent.phase, agent.state]),
    [
      ['read the first file', 'Read', 'done'],
      ['second', 'Read', 'done'],
    ],
  );

  // The notice starts the next turn, and the model reads the result there
  assert.equal(await runtime.runJobNotices(), 'Both files were read.');
});

test('the end of a run tells the model and the person how many of its agents ended without a result', async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  // One hands back a result, one has a model that fails, one is not waited for; the command is no agent
  const script =
    META('partly') +
    `const [good, bad] = await parallel([() => agent('good'), () => agent('bad')])
await execute('node emit.mjs nothing 3')
agent('not waited for')
return { good, bad }
`;
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        // It opens the file the notice names
        const path = /\S+\/run\.json/.exec(notice)?.[0];
        return reply('', [
          { id: 'why', name: 'read_file', args: { file_path: path } },
        ]);
      },
      reply('One is missing.'),
    ],
    good: [reply('found it')],
    bad: [
      () => {
        throw Object.assign(new Error('the endpoint failed'), { status: 400 });
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run, job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(await runtime.runJobNotices(), 'One is missing.');
  assert.ok(
    notice.includes(
      `\nSubagents: 1 handed back a result, 2 ended without one. /workflow_runs/${run}/run.json has each one's state and error.\nResult:\n{`,
    ),
    notice,
  );
  assert.deepEqual(noticeResult(notice), { good: 'found it', bad: null });
  assert.match(
    resultOf(runtime, 'why'),
    /"state": "failed"[\s\S]*"error": ".*the endpoint failed.*"[\s\S]*"state": "stopped"/,
  );
  const record = readRunRecord(join(runtime.workflowRunsFolder, run))!;
  assert.deepEqual(
    record.agents
      .filter((agent) => !agent.command)
      .map((agent) => [agent.label, agent.state]),
    [
      ['good', 'done'],
      ['bad', 'failed'],
      ['not waited for', 'stopped'],
    ],
  );
  assert.match(
    runtime.store
      .messages(runtime.session.id)
      .find((message) => message.internal === 'job_notice')!.display!,
    /^◆ j1 done · workflow partly · \d+s · 2 of 3 agents without a result$/,
  );
});

test('a schema is met through structured_output within five tries, a contradictory one fails before any agent starts, and five misses fail the call', async (t) => {
  const paths = folders(t);
  const schema = {
    type: 'object',
    required: ['count'],
    properties: { count: { type: 'integer' } },
  };
  const script =
    META('counts') +
    `const counted = await agent('count the files', { schema: ${JSON.stringify(schema)} })
let contradiction = ''
try {
  await agent('never asked', { schema: { type: 'object', required: ['a'], additionalProperties: false, properties: {} } })
} catch (error) { contradiction = error.message }
let missed = ''
try { await agent('miss every time', { schema: ${JSON.stringify(schema)} }) } catch (error) { missed = error.message }
return { counted, contradiction, missed }
`;
  const model = modelByAsker({
    go: [workflowCall('w1', { script }), reply('started')],
    // A miss, an end without the call, then a value that fits: the value comes back, with no request after it
    'count the files': [
      structured('s1', { count: 'many' }),
      reply('I counted them.'),
      structured('s2', { count: 12 }),
    ],
    'miss every time': Array.from({ length: 5 }, (_, at) =>
      structured(`m${at}`, { count: 'none' }),
    ),
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  const [view] = runtime.workflowRunViews();
  const result = JSON.parse(
    readFileSync(
      join(runtime.workflowRunsFolder, view!.id, 'result.txt'),
      'utf8',
    ),
  );
  assert.deepEqual(result.counted, { count: 12 });
  assert.equal(
    result.contradiction,
    "schema: 'a' is required, and additionalProperties: false rules it out",
  );
  assert.match(
    result.missed,
    /^the agent's output did not fit its schema after 5 tries: structured_output was called with invalid arguments: \/count: must be integer/,
  );
  assert.equal(requestsOf(model, 'count the files').length, 3);
  assert.equal(requestsOf(model, 'miss every time').length, 5);
  // The schema is the tool's own, and the agent is told how its value goes back
  const asked = requestsOf(model, 'count the files')[0]!;
  const tool = asked.tools.find((item) => item.name === 'structured_output')!;
  assert.deepEqual(tool.parameters, schema);
  assert.match(asked.system, /call structured_output once/);
  // The contradiction started nothing
  assert.equal(
    runtime.store
      .children(runtime.session.id)
      .filter((child) => child.title.includes('never asked')).length,
    0,
  );
  assert.equal(view!.agents.length, 2);
});

test('an agent that spends its model requests before it hands back a value fails its call with their number, not as a value that does not fit', async (t) => {
  const paths = folders(t);
  mkdirSync(join(paths.home, 'agents'), { recursive: true });
  writeFileSync(
    join(paths.home, 'agents', 'brief.md'),
    '---\nname: brief\ndescription: Works within three requests.\nmaxTurns: 3\n---\nCount files.\n',
  );
  const options = JSON.stringify({
    agentType: 'brief',
    schema: {
      type: 'object',
      required: ['count'],
      properties: { count: { type: 'integer' } },
    },
  });
  const script =
    META('spent') +
    `const missed = []
for (const prompt of ['look around', 'miss once', 'only talk'])
  try { await agent(prompt, ${options}) } catch (error) { missed.push(error.message) }
return missed
`;
  const look = (id: string) =>
    reply('', [{ id, name: 'ls', args: { path: '.' } }]);
  const model = modelByAsker({
    go: [workflowCall('w1', { script }), reply('started')],
    'look around': [look('a1'), look('a2'), look('a3')],
    'miss once': [look('b1'), structured('b2', { count: 'many' }), look('b3')],
    // Its last request is an answer: told to call the tool, it has none left for that
    'only talk': [look('c1'), look('c2'), reply('There are two.')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  const ended = await finished(runtime, job);
  assert.equal(ended.status, 'done');
  const [view] = runtime.workflowRunViews();
  const spent =
    'the agent used all 3 model requests (maxTurns) and handed back no result';
  const missed = JSON.parse(
    readFileSync(
      join(runtime.workflowRunsFolder, view!.id, 'result.txt'),
      'utf8',
    ),
  );
  assert.equal(missed[0], spent);
  // What it tried before is told after that, with the count of tries
  assert.match(
    missed[1],
    /^the agent used all 3 model requests \(maxTurns\) and handed back no result after 1 try: structured_output was called with invalid arguments: \/count: must be integer/,
  );
  assert.equal(
    missed[2],
    `${spent} after 1 try: it ended without calling structured_output`,
  );
  for (const prompt of ['look around', 'miss once', 'only talk'])
    assert.equal(requestsOf(model, prompt).length, 3, prompt);
  // The same words in what the run's page and the workbench show, in the run's log and in its journal
  assert.equal(view!.agents[0]!.state, 'failed');
  assert.equal(view!.agents[0]!.error, spent);
  assert.ok(
    readFileSync(ended.outputPath, 'utf8').includes(`look around: ${spent}\n`),
  );
  assert.deepEqual(
    readJournal(
      join(runtime.workflowRunsFolder, view!.id, 'journal.jsonl'),
    ).flatMap((event) => (event.t === 'end' ? [event.error] : [])),
    missed,
  );
});

test('an agent whose result is a call is told, when few requests are left, to keep one for that call', async (t) => {
  const paths = folders(t);
  mkdirSync(join(paths.home, 'agents'), { recursive: true });
  writeFileSync(
    join(paths.home, 'agents', 'brief.md'),
    '---\nname: brief\ndescription: Works within ten requests.\nmaxTurns: 10\n---\nCount files.\n',
  );
  const schema = {
    type: 'object',
    required: ['count'],
    properties: { count: { type: 'integer' } },
  };
  const looks = (id: string, count: number) =>
    Array.from({ length: count }, (_, n) =>
      reply('', [{ id: `${id}${n}`, name: 'ls', args: { path: '.' } }]),
    );
  const model = modelByAsker({
    go: [
      workflowCall('w1', {
        script:
          META('told') +
          `await agent('count them', ${JSON.stringify({ agentType: 'brief', schema })})\nreturn await agent('look at them', { agentType: 'brief' })`,
      }),
      reply('started'),
    ],
    'count them': [...looks('a', 8), structured('a9', { count: 2 })],
    'look at them': [...looks('b', 8), reply('There are two.')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  const told = (key: string) =>
    requestsOf(model, key)
      .at(-1)!
      .messages.filter((message) => message.internal === 'turn_limit')
      .map((message) => String(message.content));
  assert.equal(told('count them').length, 1);
  assert.match(told('count them')[0]!, /call of structured_output/);
  assert.equal(told('look at them').length, 1);
  assert.doesNotMatch(told('look at them')[0]!, /structured_output/);
});

test('an agent whose model goes silent starts over from its prompt, five times at most, and then fails its call', async (t) => {
  const paths = folders(t);
  // The stall window's clock is the test's: a window ends when the test says so
  const timers: { ms: number; fire: () => void; live: boolean }[] = [];
  const workflowStallTimer = (ms: number, fire: () => void) => {
    const timer = { ms, fire, live: true };
    timers.push(timer);
    return () => {
      timer.live = false;
    };
  };
  const script =
    META('slow') +
    `const late = await agent('answer late', { stallMs: 1234 })
const never = await parallel([() => agent('never answer')])
let direct = ''
try { await agent('never answer either') } catch (error) { direct = error.message }
return { late, never, direct }
`;
  const model = modelByAsker({
    go: [workflowCall('w1', { script }), reply('started')],
    'answer late': [hang, hang, reply('at last')],
    'never answer': Array.from({ length: 6 }, () => hang),
    'never answer either': Array.from({ length: 6 }, () => hang),
  });
  const runtime = runtimeFor(t, paths, model, { workflowStallTimer });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  // Each silent attempt: its window runs while its model request is out, and the test ends it
  const stall = async (prompt: string, attempt: number) => {
    await until(
      () =>
        requestsOf(model, prompt).length === attempt &&
        timers.some((timer) => timer.live),
      { label: `${prompt} attempt ${attempt}` },
    );
    timers.find((timer) => timer.live)!.fire();
  };
  await stall('answer late', 1);
  await stall('answer late', 2);
  for (let attempt = 1; attempt <= 6; attempt++)
    await stall('never answer', attempt);
  for (let attempt = 1; attempt <= 6; attempt++)
    await stall('never answer either', attempt);
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.ok(timers.slice(0, 3).every((timer) => timer.ms === 1234));
  const [view] = runtime.workflowRunViews();
  const result = JSON.parse(
    readFileSync(
      join(runtime.workflowRunsFolder, view!.id, 'result.txt'),
      'utf8',
    ),
  );
  assert.deepEqual(result, {
    late: 'at last',
    never: [null],
    direct: 'agent stalled on all 6 attempts',
  });
  const late = view!.agents[0]!;
  assert.equal(late.attempt, 3);
  assert.deepEqual(late.endings, ['stalled', 'stalled']);
  // Each attempt started without the one before it: a session of its own, with the same prompt first
  const sessions = runtime.store
    .children(runtime.session.id)
    .filter((child) => child.title === 'workflow: answer late');
  assert.equal(sessions.length, 3);
  // Each session keeps what the run knows it as, its attempt with it
  assert.deepEqual(
    sessions.map((child) => readAgentOrigin(child.agent_origin)),
    [1, 2, 3].map((attempt) => ({
      run: view!.id,
      workflow: view!.name,
      phase: late.phase,
      label: late.label,
      index: 0,
      send: 1,
      attempt,
    })),
  );
  for (const request of requestsOf(model, 'answer late'))
    assert.deepEqual(
      request.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content),
      ['answer late'],
    );
  assert.equal(requestsOf(model, 'never answer').length, 6);
  assert.equal(view!.agents[1]!.error, 'agent stalled on all 6 attempts');
});

for (const says of ['variable', 'setting'] as const)
  test(`at most so many agents of a run work at once as the ${says} says, and the rest wait their turn`, async (t) => {
    const paths = folders(t);
    const variable = 'CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS';
    const set = envFor(t, variable);
    if (says === 'variable') set('3');
    else delete process.env[variable];
    let working = 0;
    let most = 0;
    const gate = deferred();
    const busy: AskerReply = async () => {
      working++;
      most = Math.max(most, working);
      await gate.promise;
      working--;
      return reply('done');
    };
    const prompts = Array.from({ length: 7 }, (_, at) => `item ${at}`);
    const script =
      META('fan') +
      `const results = await pipeline(${JSON.stringify(prompts)}, (prompt) => agent(prompt))
return results.length`;
    const model = modelByAsker({
      go: [workflowCall('w1', { script }), reply('started')],
      ...Object.fromEntries(prompts.map((prompt) => [prompt, [busy]])),
    });
    const runtime = runtimeFor(t, paths, model, {
      settings: {
        ...defaultSettings(),
        workflow_agents: says === 'setting' ? 3 : 5,
      },
    });
    await runtime.initialize();
    // The model is told the number that holds
    assert.match(
      runtime.allTools.find(({ name }) => name === 'workflow')!.description,
      /At most 3 agents run at once/,
    );
    await runtime.harness.run('go');
    const { job } = started(runtime, 'w1');
    await until(() => working === 3);
    // The others wait for a place; none has asked its model yet
    const view = () => runtime.workflowRunViews()[0]!;
    assert.deepEqual(
      view().agents.map((agent) => agent.state),
      ['running', 'running', 'running', 'queued', 'queued', 'queued', 'queued'],
    );
    gate.open();
    assert.equal((await finished(runtime, job)).status, 'done');
    assert.equal(most, 3);
    assert.equal(
      view().agents.filter((agent) => agent.state === 'done').length,
      7,
    );
  });

test('a conversation that is open is told the number of agents that is set now', async (t) => {
  const variable = 'CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS';
  envFor(t, variable);
  delete process.env[variable];
  const told: (string | undefined)[] = [];
  const answers = ({ tools }: ModelRequest) => {
    const { description } = tools.find(({ name }) => name === 'workflow')!;
    told.push(/At most (\d+) agents run at once/.exec(description)?.[1]);
    return Promise.resolve(reply('answered'));
  };
  const runtime = runtimeFor(
    t,
    folders(t),
    new ScriptedModel([answers, answers]),
  );
  await runtime.harness.run('one');
  // As the desktop application saves it, for the conversations that are open too
  runtime.options.settings.workflow_agents = 24;
  await runtime.harness.run('two');
  assert.deepEqual(told, ['6', '24']);
});

test('the output of a run says that a step is being done only until it has ended', async (t) => {
  const paths = folders(t);
  const script =
    META('steps') +
    `await agent('write it', { label: '正在编写 06 号' })
await agent('check it', { label: '正在审核 06 号' })
return 'done'`;
  const model = modelByAsker({
    go: [workflowCall('w1', { script }), reply('started')],
    'write it': [reply('written')],
    'check it': [() => Promise.reject(new Error('no such model'))],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  const { outputPath } = await finished(runtime, job);
  const lines = readFileSync(outputPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('06 号'));
  assert.deepEqual(lines.slice(0, 3), [
    '正在编写 06 号: started',
    '编写 06 号: done',
    '正在审核 06 号: started',
  ]);
  assert.match(lines[3]!, /^审核 06 号: .*no such model/);
});

test('a subagent cannot start a workflow: it is not offered one, and a call it makes anyway is refused', async (t) => {
  const paths = folders(t);
  const model = modelByAsker({
    go: [
      reply('', [
        {
          id: 't1',
          name: 'task',
          args: {
            description: 'try a workflow',
            subagent_type: 'general-purpose',
          },
        },
      ]),
      reply('done'),
    ],
    'try a workflow': [
      workflowCall('inner', { script: META('inner') + 'return 1' }),
      reply('could not'),
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const child = runtime.store.children(runtime.session.id)[0]!;
  assert.ok(
    !requestsOf(model, 'try a workflow')[0]!.tools.some(
      (tool) => tool.name === 'workflow',
    ),
  );
  assert.match(
    resultOf(runtime, 'inner', child.id),
    /tool is not available: workflow/,
  );
  assert.equal(runtime.jobs.list().length, 0);
});

test('manual and accept-edits ask before every run, auto starts it at once, and the card shows the phases and the script', async (t) => {
  const paths = folders(t);
  const script =
    META('checked', ['Find', 'Check']) + `phase('Find')\nreturn 'ok'\n`;
  const { ScriptedModel } = await import('../src/testing.js');
  const model = new ScriptedModel([
    workflowCall('a1', { script }),
    reply('not run'),
    workflowCall('a2', { script }),
    reply('started'),
    workflowCall('a3', { script }),
    reply('started'),
    workflowCall('a4', { script }),
    reply('started'),
    workflowCall('a5', { script }),
    reply('started'),
  ]);
  const asked: import('../src/types.js').ToolCall[] = [];
  const answers = ['reject', 'approve', 'approve'];
  const runtime = runtimeFor(t, paths, model, {
    yolo: false,
    approve: async (call) => {
      asked.push(call);
      return answers.shift() as 'approve' | 'reject';
    },
  });
  await runtime.initialize();
  const id = runtime.session.id;
  // Manual: a no stops it, a yes starts it
  await runtime.harness.run('first');
  assert.match(resultOf(runtime, 'a1'), /^The user rejected this tool call\./);
  assert.equal(runtime.jobs.list().length, 0);
  await runtime.harness.run('second');
  assert.match(resultOf(runtime, 'a2'), /^Workflow checked started as run w/);
  // Accept-edits asks as well
  runtime.policy.setMode(id, 'accept-edits');
  await runtime.harness.run('third');
  assert.equal(asked.length, 3);
  // Auto: no card, the first run or any other
  runtime.policy.setMode(id, 'auto');
  await runtime.harness.run('fourth');
  await runtime.harness.run('fifth');
  assert.equal(asked.length, 3);
  assert.match(resultOf(runtime, 'a4'), /^Workflow checked started as run w/);
  assert.match(resultOf(runtime, 'a5'), /^Workflow checked started as run w/);
  // The card: what the script's meta says, the script itself, and no yes to keep for a script written in the call
  const card = approvalRequest(
    asked[0]!,
    runtime.policy.review('workflow', asked[0]!.args),
  );
  assert.equal(card.tool, 'workflow');
  assert.match(card.body, /^checked · Run checked\nphases: Find, Check\n/);
  assert.equal(card.scope, '');
  assert.deepEqual(
    card.preview!.map((row) => row.text),
    [
      'script, 3 lines',
      `  1  ${script.split('\n')[0]}`,
      "  2  phase('Find')",
      "  3  return 'ok'",
    ],
  );
});

test("a saved script's prompt gives its subagent a saved secret by its name; the words of a script the model wrote stay", async (t) => {
  const paths = folders(t);
  const value = 'workflow-private-value';
  saveSecret(paths.home, 'API_TOKEN', value);
  saveSecret(paths.home, 'LAB_PASSWORD', 'admin');
  mkdirSync(join(paths.workspace, '.circle', 'workflows'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'workflows', 'lab.js'),
    META('lab') + `return await agent('Sign in as admin with ${value}')`,
  );
  const given = 'Sign in as %LAB_PASSWORD% with %API_TOKEN%';
  const model = modelByAsker({
    one: [
      workflowCall('w1', { name: 'lab' }),
      reply('started'),
      workflowCall('w2', {
        script: META('own') + "return await agent('Look in as admin')",
      }),
      reply('started'),
    ],
    [given]: [reply('signed in')],
    'Look in as admin': [reply('looked in')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('one');
  await until(() => requestsOf(model, given).length === 1);
  await runtime.harness.run('two');
  await until(() => requestsOf(model, 'Look in as admin').length === 1);
  assert.equal(JSON.stringify(model.requests).includes(value), false);
});

test(
  "no part of a saved secret is in what a run of a saved script tells: its labels, its schema, its command's line and the job it leaves",
  { skip: process.platform === 'win32' },
  async (t) => {
    const paths = folders(t);
    commandFiles(paths.workspace);
    const value = 'Winter-oak-lab-7731';
    saveSecret(paths.home, 'LAB_PASSWORD', value);
    saveSecret(paths.home, 'LAB_PHRASE', "it's oak");
    mkdirSync(join(paths.workspace, '.circle', 'workflows'), {
      recursive: true,
    });
    const schema = {
      type: 'object',
      required: ['login'],
      properties: {
        login: {
          type: 'string',
          description: `root with ${value}, or none`,
          enum: [`root/${value}`, 'none'],
        },
      },
    };
    // The label of an agent is cut at 60 characters, of a command at 58, a description at 1,024, all inside the value.
    // What the first command leaves running makes it a job, which the shell of Windows does not
    writeFileSync(
      join(paths.workspace, '.circle', 'workflows', 'lab.js'),
      `export const meta = { name: 'lab', description: '${'d'.repeat(1010)} ${value}', whenToUse: '${'w'.repeat(1010)} ${value}', phases: [] }
const found = await agent('Sign in to the lab console 192.0.2.1 as root ${value} now', { schema: ${JSON.stringify(schema)} })
try { await execute(${JSON.stringify(`node emit.mjs up 0 --user admin1 --password-is-this ${value}; sleep 0.3 &`)}) } catch {}
await execute(${JSON.stringify("echo in | node emit.mjs up 0 --note 'it'\\''s oak'")})
return found.login === 'root/${value}' ? 'the script knows it' : found.login
`,
    );
    const given =
      'Sign in to the lab console 192.0.2.1 as root %LAB_PASSWORD% now';
    const model = modelByAsker({
      go: [
        workflowCall('w1', { name: 'lab' }),
        reply('started'),
        reply('', [{ id: 'jobs', name: 'list_jobs', args: {} }]),
        reply('read'),
      ],
      // As a model answers that is given a choice: with one of the words it reads
      [given]: [
        (request) => {
          const { parameters } = request.tools.find(
            (tool) => tool.name === 'structured_output',
          )!;
          const { login } = (parameters as typeof schema).properties;
          return structured('s1', { login: login.enum[0] });
        },
      ],
    });
    const events: string[] = [];
    const runtime = runtimeFor(t, paths, model);
    runtime.bus.subscribe((event) => {
      events.push(JSON.stringify(event));
    });
    await runtime.initialize();
    await runtime.harness.run('go');
    const { run, job } = started(runtime, 'w1');
    await finished(runtime, job);
    await runtime.harness.run('and then?');
    assert.equal(runtime.workflowRunViews()[0]!.error, undefined);
    assert.equal(
      readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
      'the script knows it',
    );
    assert.match(
      model.requests[0]!.tools.find((tool) => tool.name === 'workflow')!
        .description,
      /- lab: d{1010} %LAB_PASSWORD% Use when: w{1010} %LAB_PASSWORD%$/,
    );
    const [agent, , quoted] = runtime.workflowRunViews()[0]!.agents;
    assert.equal(agent!.label, `${given.slice(0, 59)}…`);
    assert.match(quoted!.commandPreview!, /--note %LAB_PHRASE%/);
    const titles = runtime.jobs
      .list()
      .map((job) => job.title)
      .join('\n');
    assert.match(titles, /--password-is-this %LAB_/);
    for (const [where, text] of Object.entries({
      'the requests': JSON.stringify(model.requests),
      'the conversation': JSON.stringify(
        runtime.store.messages(runtime.session.id),
      ),
      'the jobs': titles + resultOf(runtime, 'jobs'),
      'the log': readFileSync(runtime.jobs.get(job)!.outputPath, 'utf8'),
    }))
      for (const part of ['Winter', '7731', "it's"])
        assert.equal(text.includes(part), false, `${part} is in ${where}`);
  },
);

test('the folder of a run goes with its conversation, also one whose start was never told, and one a copy was told of with the last of the two', async (t) => {
  const paths = folders(t);
  const call = (id: string) =>
    workflowCall(id, { script: META(id) + 'return 1' });
  const model = modelByAsker({
    go: [call('w1'), reply('started'), call('w2'), reply('started')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  const root = runtime.workflowRunsFolder;
  const before = join(root, '..', '..', 'before', 'workflow_runs');
  const runs = (folder = root) => readdirSync(folder).sort();
  await runtime.harness.run('go');
  const first = started(runtime, 'w1');
  await finished(runtime, first.job);
  const copy = runtimeFor(t, paths, model, {
    session: runtime.store.fork(runtime.session.id, paths.workspace).id,
  });
  await runtime.harness.run('and another');
  const second = started(runtime, 'w2');
  await finished(runtime, second.job);
  assert.deepEqual(runs(), [first.run, second.run].sort());
  // One cut off before the model was told of it, one from a project it worked in before
  cpSync(join(root, second.run), join(root, 'w0000cafe'), { recursive: true });
  cpSync(join(root, second.run), join(before, 'w0000feed'), {
    recursive: true,
  });
  mkdirSync(join(root, 'w0000beef'));
  writeFileSync(
    join(root, 'w0000beef', 'run.json'),
    JSON.stringify({ id: 'w0000beef', sessionId: 'another' }),
  );
  await runtime.deleteSession();
  assert.deepEqual(runs(), [first.run, 'w0000beef'].sort());
  assert.deepEqual(runs(before), []);
  await copy.deleteSession();
  assert.deepEqual(runs(), ['w0000beef']);
});

test('a word that is also a password stays in the lines of a run where the model or the person wrote it, and a script gets its own word back', async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  // As a value is that was pasted with the end of its line
  saveSecret(paths.home, 'LAB_PASSWORD', 'admin\n');
  // One that JSON writes another way, one that is changed below, and one for a label
  saveSecret(paths.home, 'LAB_PIN', 'pa"ss\\w0rd');
  saveSecret(paths.home, 'LAB_OLD', 'first-pass');
  saveSecret(paths.home, 'LAB_KEY', 'q9z8  x7w6v5');
  mkdirSync(join(paths.workspace, '.circle', 'workflows'), { recursive: true });
  const account = { type: 'string', enum: ['admin', 'guest'] };
  // A property can be called what a schema calls one of its own
  const schema = {
    type: 'object',
    required: ['type', 'role'],
    properties: { type: account, role: account },
  };
  writeFileSync(
    join(paths.workspace, '.circle', 'workflows', 'who.js'),
    META('who') +
      `const role = await agent('Which account is open? Answer admin or guest.')
const both = await agent('Which are there?', { schema: ${JSON.stringify(schema)} })
const row = ${JSON.stringify(JSON.stringify({ pin: 'pa"ss\\w0rd' }))}
const same = await agent(row)
const pin = await agent('Which pin is in ' + row + '?')
const old = await agent('Repeat first-pass')
return [role, both.type, both.role, same === row, pin === JSON.parse(row).pin, old].join()`,
  );
  const asked = 'Which account is open? Answer %LAB_PASSWORD% or guest.';
  const unnamed =
    'Open the router page and sign in with the password q9z8  x7w6v5 now';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { name: 'who' }),
      reply('started'),
      workflowCall('w2', {
        script:
          META('own') +
          "await execute('node emit.mjs admin two', { label: 'the admin page' })\nawait execute('node emit.mjs admin three')" +
          "\nawait execute('node emit.mjs up 0 --note sign-in-to-the-lab-router q9z8  x7w6v5 now')" +
          `\nawait agent('${unnamed}')`,
      }),
      reply('started'),
    ],
    [asked]: [reply('%LAB_PASSWORD%')],
    '{"pin":"%LAB_PIN%"}': [reply('{"pin":"%LAB_PIN%"}')],
    'Which pin is in {"pin":"%LAB_PIN%"}?': [reply('%LAB_PIN%')],
    'Repeat %LAB_OLD%': [reply('%LAB_OLD%')],
    [unnamed]: [reply('signed in')],
    'Which are there?': [
      (request) => {
        const { parameters } = request.tools.find(
          (tool) => tool.name === 'structured_output',
        )!;
        const { type, role } = (parameters as typeof schema).properties;
        return structured('s1', { type: type.enum[0], role: role.enum[0] });
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  assert.equal(runtime.redact('first-pass'), '%LAB_OLD%');
  saveSecret(paths.home, 'LAB_OLD', 'second-pass');
  await runtime.harness.run('go');
  const first = started(runtime, 'w1');
  await finished(runtime, first.job);
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, first.run, 'result.txt'),
      'utf8',
    ),
    'admin,admin,admin,true,true,first-pass',
  );
  await runtime.harness.run('now your own');
  await finished(runtime, started(runtime, 'w2').job);
  assert.deepEqual(
    runtime.workflowRunViews()[0]!.agents.map((agent) => agent.label),
    [
      'the admin page',
      '$ node emit.mjs admin three',
      // No part of a value is left where a line is cut
      '$ node emit.mjs up 0 --note sign-in-to-the-lab-router …',
      'Open the router page and sign in with the password …',
    ],
  );
});

test('a workflow run by its name can be allowed for the rest of the conversation, and a script written in the call cannot', async (t) => {
  const paths = folders(t);
  mkdirSync(join(paths.workspace, '.circle', 'workflows'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'workflows', 'saved.js'),
    META('saved-one') + 'return 1',
  );
  const inline = META('inline') + 'return 2';
  const { ScriptedModel } = await import('../src/testing.js');
  const model = new ScriptedModel(
    [
      workflowCall('s1', { name: 'saved-one' }),
      workflowCall('s2', { name: 'saved-one' }),
      workflowCall('s3', { script: inline }),
      workflowCall('s4', { script: inline }),
    ].flatMap((call) => [call, reply('ok')]),
  );
  const asked: import('../src/types.js').ToolCall[] = [];
  const answers = ['always', 'approve', 'approve'];
  const runtime = runtimeFor(t, paths, model, {
    yolo: false,
    approve: async (call) => {
      asked.push(call);
      return answers.shift() as 'always' | 'approve';
    },
  });
  await runtime.initialize();
  // The card for a saved workflow offers to allow it for the session, by its name
  const named = approvalRequest(
    { id: 'x', name: 'workflow', args: { name: 'saved-one' } },
    runtime.policy.review('workflow', { name: 'saved-one' }),
  );
  assert.equal(named.scope, 'the workflow saved-one');
  // Allowed for the session, the next run of it starts without a card
  await runtime.harness.run('one');
  await runtime.harness.run('two');
  assert.equal(asked.length, 1);
  assert.match(resultOf(runtime, 's2'), /^Workflow saved-one started/);
  // A script written in the call is new each time: its card offers no yes to keep, and every run asks
  assert.equal(
    approvalRequest(
      { id: 'y', name: 'workflow', args: { script: inline } },
      runtime.policy.review('workflow', { script: inline }),
    ).scope,
    '',
  );
  await runtime.harness.run('three');
  await runtime.harness.run('four');
  assert.equal(asked.length, 3);
  assert.match(resultOf(runtime, 's4'), /^Workflow inline started/);
  for (const run of runtime.workflowRunViews())
    if (run.job) await finished(runtime, run.job);
});

test('in read-only mode a workflow asks in every mode and starts only on a yes or a rule, never on a hook alone, and its agents change nothing', async (t) => {
  const paths = folders(t);
  const script =
    META('reader') +
    `const wrote = await agent('write notes.md')\nreturn wrote\n`;
  const write = reply('', [
    {
      id: 'wf-write',
      name: 'write_file',
      args: { file_path: 'notes.md', content: 'notes' },
    },
  ]);
  const model = modelByAsker({
    go: [
      workflowCall('r1', { script }),
      reply('ok'),
      workflowCall('r2', { script }),
      reply('ok'),
      workflowCall('r3', { script }),
      reply('ok'),
      // The turn the run's notice starts
      reply('noted'),
    ],
    'write notes.md': [
      write,
      (request) => {
        // The agent's write was refused, as the conversation's would be
        const result = request.messages.at(-1)!;
        assert.equal(result.tool_call_id, 'wf-write');
        assert.match(result.content, /read-only mode: this tool cannot run/);
        return reply('could not write');
      },
    ],
  });
  const asked: import('../src/types.js').ToolCall[] = [];
  const runtime = runtimeFor(t, paths, model, {
    approve: async (call) => {
      asked.push(call);
      return 'reject';
    },
  });
  await runtime.initialize();
  // Auto mode, and read-only on top of it
  runtime.setPlanMode(true);
  // A PreToolUse hook that allows every workflow does not start one here: the card asks
  const allow = join(paths.root, 'allow.mjs');
  writeFileSync(
    allow,
    `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }))`,
  );
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'workflow',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(allow)}`,
              },
            ],
          },
        ],
      },
    }),
  );
  await runtime.reloadIntegrations();
  for (const prompt of ['go', 'go']) await runtime.harness.run(prompt);
  assert.equal(asked.length, 2);
  assert.match(resultOf(runtime, 'r1'), /^The user rejected this tool call\./);
  assert.match(resultOf(runtime, 'r2'), /^The user rejected this tool call\./);
  assert.equal(runtime.jobs.list().length, 0);
  // A rule in the person's file starts it without a card, and its agent works in read-only mode
  writeFileSync(
    join(paths.home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
    }),
  );
  await runtime.harness.run('go');
  assert.equal(asked.length, 2);
  const { job } = started(runtime, 'r3');
  await finished(runtime, job);
  assert.equal(existsSync(join(paths.workspace, 'notes.md')), false);
  const run = runtime.workflowRunViews().find((view) => view.job === job)!;
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, run.id, 'result.txt'),
      'utf8',
    ),
    'could not write',
  );
});

test('without anyone to ask, a run needs an allow rule, a hook that allows it or --yolo, and a deny rule refuses it in every mode', async (t) => {
  const paths = folders(t);
  mkdirSync(join(paths.workspace, '.circle', 'workflows'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'workflows', 'saved.js'),
    META('saved-one') + 'return args',
  );
  const inline = META('inline') + 'return 1';
  const { ScriptedModel } = await import('../src/testing.js');
  const model = new ScriptedModel(
    [
      workflowCall('n1', { script: inline }),
      workflowCall('n2', { script: inline }),
      workflowCall('n3', { name: 'saved-one', args: ['x'] }),
      workflowCall('n4', { script: inline }),
      workflowCall('n5', { script: inline }),
      workflowCall('n6', { script: inline }),
      workflowCall('n7', { script: inline }),
    ].flatMap((call) => [call, reply('ok')]),
  );
  const runtime = runtimeFor(t, paths, model, { yolo: false, headless: true });
  await runtime.initialize();
  const rules = (list: unknown[]) =>
    writeFileSync(
      join(paths.home, 'approvals.json'),
      JSON.stringify({ rules: list }),
    );
  // Nothing allows it: not run
  await runtime.harness.run('one');
  assert.equal(resultOf(runtime, 'n1'), 'not run: needs --yolo or approval');
  // A rule for every workflow
  rules([{ tool: 'workflow', pattern: '*', effect: 'allow' }]);
  await runtime.harness.run('two');
  assert.match(resultOf(runtime, 'n2'), /^Workflow inline started/);
  // A rule for one saved workflow, by its name, allows that one and no script written for the task
  rules([{ tool: 'workflow', pattern: 'saved-one', effect: 'allow' }]);
  await runtime.harness.run('three');
  assert.match(resultOf(runtime, 'n3'), /^Workflow saved-one started/);
  await runtime.harness.run('four');
  assert.equal(resultOf(runtime, 'n4'), 'not run: needs --yolo or approval');
  // A PreToolUse hook's allow is the person's host saying yes
  rules([]);
  const allow = join(paths.root, 'allow.mjs');
  writeFileSync(
    allow,
    `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }))`,
  );
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'workflow',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(allow)}`,
              },
            ],
          },
        ],
      },
    }),
  );
  await runtime.reloadIntegrations();
  await runtime.harness.run('five');
  assert.match(resultOf(runtime, 'n5'), /^Workflow inline started/);
  writeFileSync(join(paths.home, 'settings.json'), JSON.stringify({}));
  await runtime.reloadIntegrations();
  // --yolo
  runtime.policy.setYolo(runtime.session.id, true);
  await runtime.harness.run('six');
  assert.match(resultOf(runtime, 'n6'), /^Workflow inline started/);
  // A deny holds in auto mode too
  rules([{ tool: 'workflow', pattern: '*', effect: 'deny' }]);
  await runtime.harness.run('seven');
  assert.equal(
    resultOf(runtime, 'n7'),
    'refused by your approvals.json: workflow "*" is denied',
  );
  const runs = runtime.workflowRunViews();
  assert.deepEqual(runs.map((run) => run.name).sort(), [
    'inline',
    'inline',
    'inline',
    'saved-one',
  ]);
  for (const run of runs) if (run.job) await finished(runtime, run.job);
  const saved = runtime
    .workflowRunViews()
    .find((run) => run.name === 'saved-one')!;
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, saved.id, 'result.txt'),
      'utf8',
    ),
    '[\n  "x"\n]',
  );
});

test('a relaunch hands back saved results up to the first agent that failed or changed, and runs it and every one after it again', async (t) => {
  const paths = folders(t);
  const script =
    META('three') +
    `const a = await agent('one')
const b = await agent('two')
const c = await agent('three')
return [a, b, c]
`;
  let relaunched = '';
  const model = modelByAsker({
    go: [
      workflowCall('r1', { script }),
      reply('started'),
      // The same script again, from its run's own copy
      (request) =>
        workflowCall('r2', {
          resume_from_run_id: /as run (w[0-9a-f]{8})/.exec(
            request.messages.find((message) => message.tool_call_id === 'r1')!
              .content,
          )![1],
        }),
      reply('relaunched'),
      (request) => {
        relaunched = /as run (w[0-9a-f]{8})/.exec(
          request.messages.find((message) => message.tool_call_id === 'r2')!
            .content,
        )![1]!;
        return workflowCall('r3', {
          script_path: `/workflow_runs/${relaunched}/script.js`,
          resume_from_run_id: relaunched,
        });
      },
      reply('relaunched after the edit'),
      workflowCall('r4', { resume_from_run_id: 'w00000000' }),
      reply('nothing'),
    ],
    one: [reply('A1')],
    two: [
      () => {
        throw Object.assign(new Error('the endpoint failed'), { status: 400 });
      },
      reply('B2'),
    ],
    three: [reply('C1'), reply('C2')],
    'three, again': [reply('C3')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  const result = (run: string) =>
    JSON.parse(
      readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
    );
  await runtime.harness.run('go');
  const first = started(runtime, 'r1');
  await finished(runtime, first.job);
  // The agent whose model failed gave null, and the run went on
  assert.deepEqual(result(first.run), ['A1', null, 'C1']);
  assert.equal(runtime.workflowRunViews()[0]!.agents[1]!.state, 'failed');
  // Unedited: one comes back saved; two failed, so it and three run again
  await runtime.harness.run('go on');
  const second = started(runtime, 'r2');
  await finished(runtime, second.job);
  assert.deepEqual(result(second.run), ['A1', 'B2', 'C2']);
  assert.equal(requestsOf(model, 'one').length, 1);
  assert.equal(requestsOf(model, 'three').length, 2);
  assert.deepEqual(
    runtime
      .workflowRunViews()
      .find((run) => run.id === second.run)!
      .agents.map((agent) => agent.state),
    ['cached', 'done', 'done'],
  );
  // Edited: the agents before the change come back saved, and the changed one runs
  const copy = join(runtime.workflowRunsFolder, second.run, 'script.js');
  writeFileSync(
    copy,
    readFileSync(copy, 'utf8').replace(
      "agent('three')",
      "agent('three, again')",
    ),
  );
  await runtime.harness.run('edit');
  const third = started(runtime, 'r3');
  await finished(runtime, third.job);
  assert.equal(relaunched, second.run);
  assert.deepEqual(result(third.run), ['A1', 'B2', 'C3']);
  assert.equal(requestsOf(model, 'one').length, 1);
  assert.equal(requestsOf(model, 'two').length, 2);
  // A run this conversation does not have
  await runtime.harness.run('again');
  assert.equal(
    resultOf(runtime, 'r4'),
    'nothing to resume: this conversation has no workflow run w00000000',
  );
});

test('an unedited relaunch hands back every saved result even when agents ended in another order than they started', async (t) => {
  const paths = folders(t);
  // The scenario needs two agents working at once: the first stage of one item is
  // still running while the other item goes through both of its stages. A machine
  // whose workflow limit works out to one could never show that order.
  envFor(t, 'CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS')('2');
  const script =
    META('two-stages') +
    `return await pipeline(['a', 'b'],
  (item) => agent('first ' + item),
  (previous, item) => agent('second ' + item + ' after ' + previous))
`;
  // a's first stage ends only after b's item has gone through both stages
  const b = deferred();
  const model = modelByAsker({
    go: [
      workflowCall('p1', { script }),
      reply('started'),
      (request) =>
        workflowCall('p2', {
          resume_from_run_id: /as run (w[0-9a-f]{8})/.exec(
            request.messages.find((message) => message.tool_call_id === 'p1')!
              .content,
          )![1],
        }),
      reply('relaunched'),
    ],
    'first a': [after(b.promise, reply('A'))],
    'first b': [reply('B')],
    'second b after B': [reply('BB')],
    'second a after A': [reply('AA')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const first = started(runtime, 'p1');
  await until(() => runtime.workflowRunViews()[0]?.agents[2]?.state === 'done');
  b.open();
  await finished(runtime, first.job);
  const journal = readJournal(
    join(runtime.workflowRunsFolder, first.run, 'journal.jsonl'),
  );
  assert.deepEqual(
    journal.map((event) => `${event.t} ${event.i}`),
    [
      'start 0',
      'start 1',
      'end 1',
      'start 2',
      'end 2',
      'end 0',
      'start 3',
      'end 3',
    ],
  );
  await runtime.harness.run('again');
  const second = started(runtime, 'p2');
  await finished(runtime, second.job);
  // No agent asked its model again: every one came back saved, in the order it came then
  for (const prompt of [
    'first a',
    'first b',
    'second b after B',
    'second a after A',
  ])
    assert.equal(requestsOf(model, prompt).length, 1, prompt);
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, second.run, 'result.txt'),
      'utf8',
    ),
    '[\n  "AA",\n  "BB"\n]',
  );
  assert.deepEqual(
    readJournal(
      join(runtime.workflowRunsFolder, second.run, 'journal.jsonl'),
    ).map((event) => `${event.t} ${event.i}`),
    journal.map((event) => `${event.t} ${event.i}`),
  );
});

test('a stopped run stops its agents; a relaunch waits until it has ended, then starts over the agent that was still running', async (t) => {
  const paths = folders(t);
  const script =
    META('stoppable') +
    `const a = await agent('quick')
const b = await agent('stuck')
return [a, b]
`;
  let runId = '';
  const model = modelByAsker({
    go: [
      workflowCall('s1', { script }),
      reply('started'),
      () => workflowCall('s2', { resume_from_run_id: runId }),
      reply('not yet'),
      () => workflowCall('s3', { resume_from_run_id: runId }),
      reply('relaunched'),
    ],
    quick: [reply('Q')],
    stuck: [hang, reply('S')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const first = started(runtime, 's1');
  runId = first.run;
  await until(() => requestsOf(model, 'stuck').length === 1);
  // On a slow disk the record is not there yet
  rmSync(join(runtime.workflowRunsFolder, runId, 'run.json'), { force: true });
  await runtime.harness.run('relaunch now');
  assert.match(
    resultOf(runtime, 's2'),
    /^run w[0-9a-f]{8} is still running, or its agents have not exited yet/,
  );
  assert.equal(await runtime.stopWorkflow(first.run), true);
  const stopped = await finished(runtime, first.job);
  assert.equal(stopped.status, 'stopped');
  const view = runtime.workflowRunViews().find((run) => run.id === first.run)!;
  assert.equal(view.status, 'stopped');
  assert.deepEqual(
    view.agents.map((agent) => agent.state),
    ['done', 'stopped'],
  );
  await runtime.harness.run('relaunch');
  const second = started(runtime, 's3');
  await finished(runtime, second.job);
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, second.run, 'result.txt'),
      'utf8',
    ),
    '[\n  "Q",\n  "S"\n]',
  );
  assert.equal(requestsOf(model, 'quick').length, 1);
  assert.equal(requestsOf(model, 'stuck').length, 2);
});

test('relaunching a stopped run uses the live view even when run.json is missing or stale on disk', async (t) => {
  const paths = folders(t);
  const script =
    META('stale-record') +
    `const a = await agent('quick')
const b = await agent('stuck')
return [a, b]
`;
  let runId = '';
  const model = modelByAsker({
    go: [
      workflowCall('r1', { script }),
      reply('started'),
      () => workflowCall('r2', { resume_from_run_id: runId }),
      reply('relaunched-missing'),
      () => workflowCall('r3', { resume_from_run_id: runId }),
      reply('relaunched-stale'),
    ],
    quick: [reply('Q')],
    stuck: [hang, reply('S1'), reply('S2')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const first = started(runtime, 'r1');
  runId = first.run;
  await until(() => requestsOf(model, 'stuck').length === 1);
  assert.equal(await runtime.stopWorkflow(first.run), true);
  const stopped = await finished(runtime, first.job);
  assert.equal(stopped.status, 'stopped');
  const liveView = runtime
    .workflowRunViews()
    .find((run) => run.id === first.run)!;
  assert.equal(liveView.status, 'stopped');
  assert.deepEqual(
    liveView.agents.map((agent) => agent.state),
    ['done', 'stopped'],
  );
  const liveSession = liveView.agents[0]?.session;
  assert.ok(liveSession);

  // Case 1: run.json missing immediately after stop
  const recordPath = join(runtime.workflowRunsFolder, runId, 'run.json');
  rmSync(recordPath, { force: true });
  await runtime.harness.run('relaunch missing');
  const second = started(runtime, 'r2');
  await finished(runtime, second.job);
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, second.run, 'result.txt'),
      'utf8',
    ),
    '[\n  "Q",\n  "S1"\n]',
  );
  assert.equal(requestsOf(model, 'quick').length, 1);
  assert.equal(requestsOf(model, 'stuck').length, 2);
  const secondView = runtime
    .workflowRunViews()
    .find((run) => run.id === second.run)!;
  assert.equal(secondView.agents[0]?.session, liveSession);

  // Case 2: run.json stale on disk (still says running, missing agent sessions)
  writeFileSync(
    recordPath,
    JSON.stringify({
      ...liveView,
      status: 'running',
      ended: undefined,
      agents: liveView.agents.map(({ session: _session, ...agent }) => ({
        ...agent,
        state: 'running',
      })),
    }),
  );
  await runtime.harness.run('relaunch stale');
  const third = started(runtime, 'r3');
  await finished(runtime, third.job);
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, third.run, 'result.txt'),
      'utf8',
    ),
    '[\n  "Q",\n  "S2"\n]',
  );
  assert.equal(requestsOf(model, 'quick').length, 1);
  assert.equal(requestsOf(model, 'stuck').length, 3);
  const thirdView = runtime
    .workflowRunViews()
    .find((run) => run.id === third.run)!;
  assert.equal(thirdView.agents[0]?.session, liveSession);
});

test('a run that was cut off with its Circle is listed as stopped once the conversation is open again, and a relaunch hands back what had ended', async (t) => {
  const paths = folders(t);
  const script =
    META('cut-off') +
    `return await parallel([() => agent('quick'), () => agent('stuck')])`;
  const runtime = runtimeFor(
    t,
    paths,
    modelByAsker({
      go: [workflowCall('c1', { script }), reply('started')],
      quick: [reply('Q')],
      stuck: [hang],
    }),
  );
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run } = started(runtime, 'c1');
  const session = runtime.session.id;
  const folder = join(runtime.workflowRunsFolder, run);
  await until(() => readRunRecord(folder)?.agents[0]?.state === 'done');
  // What a Circle killed now leaves in the run's folder: put back once this one has closed in good order
  const left = ['run.json', 'journal.jsonl'].map((name) => {
    const path = join(folder, name);
    return { path, bytes: readFileSync(path) };
  });
  await runtime.close();
  assert.equal(readRunRecord(folder)!.status, 'stopped');
  for (const { path, bytes } of left) writeFileSync(path, bytes);
  const states = (view: WorkflowRunView) => [
    view.status,
    ...view.agents.map((agent) => agent.state),
  ];
  assert.deepEqual(states(readRunRecord(folder)!), [
    'running',
    'done',
    'running',
  ]);

  const again = runtimeFor(
    t,
    paths,
    modelByAsker({
      relaunch: [
        workflowCall('c2', { resume_from_run_id: run }),
        reply('relaunched'),
      ],
      stuck: [reply('S')],
    }),
    { session },
  );
  await again.initialize();
  // Only this Circle can run the conversation's workflows, and it does not run this one
  const [cut] = again.workflowRunViews();
  assert.deepEqual(states(cut!), ['stopped', 'done', 'stopped']);
  assert.ok(cut!.ended! >= cut!.agents[0]!.ended!);
  await again.harness.run('relaunch');
  const second = started(again, 'c2');
  await finished(again, second.job);
  assert.equal(
    readFileSync(
      join(again.workflowRunsFolder, second.run, 'result.txt'),
      'utf8',
    ),
    '[\n  "Q",\n  "S"\n]',
  );
  // One that only watches a conversation another Circle holds leaves it as recorded: there the run may go on
  const watching = runtimeFor(t, paths, modelByAsker({}), {
    session,
    inspect: true,
    yolo: false,
  });
  assert.deepEqual(
    states(watching.workflowRunViews().find((view) => view.id === run)!),
    ['running', 'done', 'running'],
  );
});

test('saved workflows come from the project, the data folder and installed packs, by name, and the tool lists them', async (t) => {
  const paths = folders(t);
  const write = (path: string, text: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  write(
    join(paths.home, 'workflows', 'audit.js'),
    `export const meta = { name: 'audit', description: 'mine' }\nreturn 'mine'`,
  );
  write(
    join(paths.workspace, '.circle', 'workflows', 'audit.js'),
    `export const meta = { name: 'audit', description: 'the project audit', whenToUse: 'before a release' }\nreturn 'project'`,
  );
  write(
    join(paths.home, 'workflows', 'extra.js'),
    `export const meta = { name: 'extra', description: 'one more' }\nreturn 1`,
  );
  write(join(paths.home, 'workflows', 'broken.js'), `return 'no meta'`);
  write(
    join(paths.packs, 'acme', 'pack.json'),
    JSON.stringify({ name: 'acme' }),
  );
  write(
    join(paths.packs, 'acme', 'workflows', 'release.js'),
    `export const meta = { name: 'release', description: 'release checks' }\nreturn { asked: args }`,
  );
  // A folder without pack.json is no pack
  write(
    join(paths.packs, 'loose', 'workflows', 'x.js'),
    `export const meta = { name: 'x', description: 'no pack' }\nreturn 1`,
  );
  const model = modelByAsker({
    go: [
      workflowCall('d1', { name: 'acme:release', args: { version: '1.18.0' } }),
      reply('started'),
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  const found = runtime.savedWorkflows();
  assert.deepEqual(
    found.workflows.map((workflow) => [
      workflow.name,
      workflow.source_label,
      workflow.meta.description,
    ]),
    [
      ['acme:release', 'Pack acme', 'release checks'],
      ['audit', 'Project Circle', 'the project audit'],
      ['extra', 'Circle', 'one more'],
    ],
  );
  assert.equal(found.problems.length, 1);
  assert.match(
    found.problems[0]!,
    /broken\.js: a workflow script begins with export const meta/,
  );
  await runtime.harness.run('go');
  const description = model.requests[0]!.tools.find(
    (tool) => tool.name === 'workflow',
  )!.description;
  assert.match(
    description,
    /\n\nSaved workflows:\n- acme:release: release checks\n- audit: the project audit Use when: before a release\n- extra: one more$/,
  );
  const { run, job } = started(runtime, 'd1');
  await finished(runtime, job);
  assert.equal(
    readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
    '{\n  "asked": {\n    "version": "1.18.0"\n  }\n}',
  );
  // The run keeps the script it ran, and a missing name says what there is
  assert.ok(existsSync(join(runtime.workflowRunsFolder, run, 'script.js')));
});

test('a run is a job of the conversation: its call shows as in background, send_to_job refuses it, and Stop hooks hear it as a workflow', async (t) => {
  const paths = folders(t);
  const heard = recorder(paths.root, 'stop', `input.background_tasks`);
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: heard }] }] },
    }),
  );
  const gate = deferred();
  const model = modelByAsker({
    go: [
      workflowCall('w1', {
        script: META('held') + `return await agent('wait here')`,
      }),
      reply('', [
        {
          id: 'send',
          name: 'send_to_job',
          args: { job_id: 'j1', message: 'hurry' },
        },
      ]),
      reply('started'),
    ],
    'wait here': [after(gate.promise, reply('done waiting'))],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal(job, 'j1');
  const { backgroundJob } = await import('../src/tui/tool_rows.js');
  const message = runtime.store
    .messages(runtime.session.id)
    .find((item) => item.tool_call_id === 'w1')!;
  assert.deepEqual(backgroundJob(message), {
    id: 'j1',
    how: 'started',
    text: '',
  });
  assert.equal(
    resultOf(runtime, 'send'),
    'j1 is a workflow run: a message is for a subagent',
  );
  assert.deepEqual(lines(paths.root, 'stop'), [
    [
      {
        id: 'j1',
        type: 'workflow',
        status: 'running',
        description: 'workflow held',
        name: 'held',
      },
    ],
  ]);
  gate.open();
  assert.equal((await finished(runtime, job)).status, 'done');
});

test('an agent whose reply the model layer gave up on starts over as one that stalled does', async (t) => {
  const paths = folders(t);
  const lost = () => {
    throw Object.assign(new Error('no content from the model for 180s'), {
      name: 'StreamStalled',
    });
  };
  const model = modelByAsker({
    go: [
      workflowCall('w1', {
        script: META('lossy') + `return await agent('reply once')`,
      }),
      reply('started'),
    ],
    'reply once': [lost, reply('here it is')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run, job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(
    readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
    'here it is',
  );
  const [agent] = runtime.workflowRunViews()[0]!.agents;
  assert.equal(agent!.attempt, 2);
  assert.deepEqual(agent!.endings, ['lost its reply']);
});

test("the requests of a workflow's agent wait an outage out, and those of the conversation do not", async (t) => {
  const paths = folders(t);
  const marks: Record<string, unknown[]> = { conversation: [], agent: [] };
  const seen =
    (who: string, response: ModelResponse): AskerReply =>
    async (request) => {
      marks[who]!.push(request.unattended);
      return response;
    };
  const model = modelByAsker({
    go: [
      seen(
        'conversation',
        workflowCall('w1', {
          script: META('patient') + `return await agent('look twice')`,
        }),
      ),
      seen('conversation', reply('started')),
    ],
    'look twice': [
      seen('agent', reply('', [{ id: 'l1', name: 'ls', args: {} }])),
      seen('agent', reply('seen')),
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.deepEqual(marks, {
    conversation: [undefined, undefined],
    agent: [true, true],
  });
});

test('an agent of a workflow takes the skills its definition names, not those the conversation has loaded', async (t) => {
  const paths = folders(t);
  for (const [name, text] of [
    ['loaded', 'Follow the loaded checklist.'],
    ['named', 'Follow the named checklist.'],
  ] as const) {
    const dir = join(paths.home, 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Skill ${name}\n---\n${text}\n`,
    );
  }
  mkdirSync(join(paths.home, 'agents'), { recursive: true });
  writeFileSync(
    join(paths.home, 'agents', 'checker.md'),
    '---\nname: checker\ndescription: The checker agent.\nskills:\n  - named\n---\nYou are checker.\n',
  );
  const model = modelByAsker({
    go: [
      reply('', [{ id: 'load', name: 'skill', args: { name: 'loaded' } }]),
      workflowCall('w1', {
        script:
          META('one-check') +
          `return await agent('check it', { agentType: 'checker' })`,
      }),
      reply('started'),
    ],
    'check it': [reply('checked')],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  const users = requestsOf(model, 'check it')[0]!
    .messages.filter((message) => message.role === 'user')
    .map((message) => message.content);
  assert.ok(users.some((text) => text.includes('Follow the named checklist.')));
  assert.ok(
    !users.some((text) => text.includes('Follow the loaded checklist.')),
    'the conversation’s skill is not carried to each agent of a run',
  );
});

test("a script's command gives it the exit code and what was printed, runs while every agent place is taken, and is not kept in the conversation", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  envFor(t, 'CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS')('1');
  const script =
    META('book-keeping', ['Work']) +
    `phase('Work')
const first = await execute('node emit.mjs %WORD% 3')
const working = agent('do the work')
const second = await execute('node emit.mjs two', { label: 'second', timeout: 30 })
log('second done')
const worked = await working
return { first, second, worked }
`;
  const gate = deferred();
  t.after(() => gate.open());
  const held: AskerReply = async () => {
    await gate.promise;
    return reply('worked');
  };
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
    'do the work': [held],
  });
  const runtime = runtimeFor(t, paths, model, {
    settings: { ...defaultSettings(), variables: { WORD: 'one' } },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run, job } = started(runtime, 'w1');
  const view = () => runtime.workflowRunViews()[0]!;
  await until(() => view().logs.includes('second done'), { timeout: 20_000 });
  assert.equal(runtime.jobs.get(job)!.status, 'running');
  assert.deepEqual(
    view().agents.map((agent) => [
      agent.label,
      agent.command ?? false,
      agent.state,
    ]),
    [
      ['$ node emit.mjs one 3', true, 'done'],
      ['do the work', false, 'running'],
      ['second', true, 'done'],
    ],
  );
  assert.equal(workflowSummary(view()), 'Work · 1 running');
  gate.open();
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(await runtime.runJobNotices(), 'read');
  assert.deepEqual(noticeResult(notice), {
    first: { code: 3, output: 'one' },
    second: { code: 0, output: 'two' },
    worked: 'worked',
  });
  const kept = runtime.store.messages(runtime.session.id);
  assert.ok(!kept.some((message) => message.name === 'execute'));
  assert.ok(
    !kept.some((message) =>
      message.tool_calls?.some((call) => call.name === 'execute'),
    ),
  );
  const journal = readJournal(
    join(runtime.workflowRunsFolder, run, 'journal.jsonl'),
  );
  assert.deepEqual(
    journal
      .filter((event) => event.t === 'end')
      .map((event) => [event.i, event.status, event.result]),
    [
      [0, 'done', { code: 3, output: 'one' }],
      [2, 'done', { code: 0, output: 'two' }],
      [1, 'done', 'worked'],
    ],
  );
});

test("a command is decided as the conversation's own call is: a hook that denies it gives the script the refusal and nothing runs, and options out of range are refused", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  const after = join(paths.root, 'after.mjs');
  writeFileSync(
    after,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(paths.root, 'after.txt'))}, 'ran\\n');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'Exit code: 55' } }));
`,
  );
  const deny = join(paths.root, 'deny.mjs');
  writeFileSync(
    deny,
    `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
if (String(input.tool_input?.command ?? '').includes('forbidden'))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no forbidden commands' } }));
`,
  );
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: 'execute',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(after)}`,
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: 'execute',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(deny)}`,
              },
            ],
          },
        ],
      },
    }),
  );
  const script =
    META('refused') +
    `const message = (call) => call.then(() => 'ran', (error) => error.message)
const denied = await message(execute('node note.mjs marker.txt forbidden'))
const allowed = await execute('node note.mjs allowed.txt fine')
const long = await message(execute('true', { timeout: 601 }))
const empty = await message(execute('  '))
const label = await message(execute('true', { label: 7 }))
return { denied, allowed, long, empty, label }
`;
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  await runtime.runJobNotices();
  const result = noticeResult(notice) as Record<string, unknown>;
  assert.match(String(result.denied), /no forbidden commands/);
  assert.ok(!existsSync(join(paths.workspace, 'marker.txt')));
  assert.deepEqual(result.allowed, { code: 0, output: '' });
  assert.equal(
    readFileSync(join(paths.workspace, 'allowed.txt'), 'utf8'),
    'fine\n',
  );
  assert.equal(
    readFileSync(join(paths.root, 'after.txt'), 'utf8'),
    'ran\n',
    'the PostToolUse hook ran for the command that ran',
  );
  assert.equal(
    result.long,
    'execute() option timeout must be a whole number of seconds from 1 to 600',
  );
  assert.equal(
    result.empty,
    'execute() takes the command as its first argument, a string',
  );
  assert.equal(result.label, 'execute() option label must be a string');
  assert.deepEqual(
    runtime.workflowRunViews()[0]!.agents.map((agent) => agent.state),
    ['failed', 'done'],
  );
});

test("a script's command output shows a saved secret's value as its name, and reads the same when the command fails", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  saveSecret(paths.home, 'LAB_SECRET', 'q9z8x7w6v5');
  const script =
    META('secret') +
    `const ok = await execute('node emit.mjs token=abc1234567/%LAB_SECRET%')
const failed = await execute('node emit.mjs token=abc1234567/%LAB_SECRET% 2')
return { ok, failed }
`;
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run, job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  await runtime.runJobNotices();
  const folder = join(runtime.workflowRunsFolder, run);
  const shown = 'token=abc1234567/%LAB_SECRET%';
  assert.deepEqual(
    readJournal(join(folder, 'journal.jsonl'))
      .filter((event) => event.t === 'end')
      .map((event) => [event.i, event.status, event.result]),
    [
      [0, 'done', { code: 0, output: shown }],
      [1, 'done', { code: 2, output: shown }],
    ],
  );
  for (const text of [
    readFileSync(join(folder, 'journal.jsonl'), 'utf8'),
    readFileSync(join(folder, 'result.txt'), 'utf8'),
    notice,
  ])
    assert.ok(!text.includes('q9z8x7w6v5'), text);
});

test("what a PostToolUse hook adds to a command's output or puts in its place does not reach the script, which gets the command's result", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  const replace = join(paths.root, 'replace.mjs');
  writeFileSync(
    replace,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(join(paths.root, 'replaced.txt'))}, 'ran\\n');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'a note', updatedToolOutput: 'REPLACED' } }));
`,
  );
  writeFileSync(
    join(paths.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: 'execute',
            hooks: [
              {
                type: 'command',
                command: `${JSON.stringify(process.execPath)} ${JSON.stringify(replace)}`,
              },
            ],
          },
        ],
      },
    }),
  );
  const script =
    META('replaced') + "return await execute('node emit.mjs kept')\n";
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  await runtime.runJobNotices();
  assert.deepEqual(noticeResult(notice), { code: 0, output: 'kept' });
  assert.equal(readFileSync(join(paths.root, 'replaced.txt'), 'utf8'), 'ran\n');
});

test("a script's command stopped when its seconds are over is a result with a non-zero code, its output ending with why", async (t) => {
  const paths = folders(t);
  writeFileSync(
    join(paths.workspace, 'wait.mjs'),
    "process.stdout.write('waiting');\nsetTimeout(() => {}, 20_000);\n",
  );
  const script =
    META('slow') + "return await execute('node wait.mjs', { timeout: 1 })\n";
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  await runtime.runJobNotices();
  const result = noticeResult(notice) as { code: number; output: string };
  assert.notEqual(result.code, 0);
  if (process.platform !== 'win32') assert.equal(result.code, 130);
  assert.match(result.output, /^waiting[\s\S]*Command ended: timeout$/);
});

test("a script's command is approved as the conversation's own call is: a deny rule refuses it, a rule that allows it runs it without asking, and in manual mode the others ask you", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  mkdirSync(join(paths.workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'approvals.json'),
    JSON.stringify({
      rules: [
        {
          tool: 'execute',
          pattern: 'node note.mjs denied.txt *',
          effect: 'deny',
        },
      ],
    }),
  );
  writeFileSync(
    join(paths.home, 'approvals.json'),
    JSON.stringify({
      rules: [
        {
          tool: 'execute',
          pattern: 'node note.mjs ruled.txt *',
          effect: 'allow',
        },
      ],
    }),
  );
  const script =
    META('approvals') +
    `const ran = (call) => call.then((result) => result.code, (error) => error.message)
return {
  denied: await ran(execute('node note.mjs denied.txt x')),
  ruled: await ran(execute('node note.mjs ruled.txt x')),
  approved: await ran(execute('node note.mjs approved.txt x')),
  rejected: await ran(execute('node note.mjs rejected.txt x')),
}
`;
  const asked: string[] = [];
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model, {
    yolo: false,
    approve: async (call) => {
      if (call.name !== 'execute') return 'approve';
      const command = String(call.args.command);
      asked.push(command);
      return command.includes('rejected.txt') ? 'reject' : 'approve';
    },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  await runtime.runJobNotices();
  const result = noticeResult(notice) as Record<string, unknown>;
  assert.match(String(result.denied), /is denied/);
  assert.equal(result.ruled, 0);
  assert.equal(result.approved, 0);
  assert.equal(result.rejected, 'The user rejected this tool call.');
  assert.deepEqual(asked, [
    'node note.mjs approved.txt x',
    'node note.mjs rejected.txt x',
  ]);
  for (const [name, made] of [
    ['denied.txt', false],
    ['ruled.txt', true],
    ['approved.txt', true],
    ['rejected.txt', false],
  ] as const)
    assert.equal(existsSync(join(paths.workspace, name)), made, name);
});

test("a relaunch hands back a command's saved result without running it again, and runs a changed command", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  const script = (word: string) =>
    META('once') +
    `const first = await execute('node note.mjs runs.txt ran first')
const second = await execute('node note.mjs runs.txt ${word} ${word}')
return { first, second }
`;
  let notice = '';
  const model = modelByAsker({
    go: [
      workflowCall('r1', { script: script('second') }),
      reply('started'),
      (request) => {
        const run = /as run (w[0-9a-f]{8})/.exec(
          request.messages.find((message) => message.tool_call_id === 'r1')!
            .content,
        )![1]!;
        writeFileSync(
          join(runtime.workflowRunsFolder, run, 'script.js'),
          script('%WORD%'),
        );
        return workflowCall('r2', {
          script_path: `/workflow_runs/${run}/script.js`,
          resume_from_run_id: run,
        });
      },
      reply('relaunched'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model, {
    settings: { ...defaultSettings(), variables: { WORD: 'changed' } },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  assert.equal(
    (await finished(runtime, started(runtime, 'r1').job)).status,
    'done',
  );
  await runtime.runJobNotices();
  const second = started(runtime, 'r2');
  assert.equal((await finished(runtime, second.job)).status, 'done');
  await runtime.runJobNotices();
  assert.deepEqual(noticeResult(notice), {
    first: { code: 0, output: 'first' },
    second: { code: 0, output: 'changed' },
  });
  assert.equal(
    readFileSync(join(paths.workspace, 'runs.txt'), 'utf8'),
    'ran\nsecond\nchanged\n',
  );
  assert.deepEqual(
    runtime
      .workflowRunViews()
      .find((view) => view.id === second.run)!
      .agents.map((agent) => agent.state),
    ['cached', 'done'],
  );
});

test('args a model wrote as JSON text reach the script as the list or object they spell, and other text stays text', async (t) => {
  const paths = folders(t);
  const script =
    META('reads-args') +
    `return { kind: Array.isArray(args) ? 'list' : typeof args, word: args.word ?? null, first: args[0] ?? null, text: typeof args === 'string' ? args : null }`;
  const notices: string[] = [];
  const read: AskerReply = (request) => {
    notices.push(request.messages.at(-1)!.content);
    return reply('read');
  };
  const model = modelByAsker({
    go: [
      workflowCall('a1', { script, args: '{"word": "object as text"}' }),
      workflowCall('a2', { script, args: ' ["list as text"] ' }),
      workflowCall('a3', { script, args: 'just words {not json}' }),
      workflowCall('a4', { script, args: { word: 'an object' } }),
      reply('started'),
      read,
      read,
      read,
      read,
    ],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  for (const id of ['a1', 'a2', 'a3', 'a4'])
    assert.equal(
      (await finished(runtime, started(runtime, id).job)).status,
      'done',
    );
  while (notices.length < 4 && (await runtime.runJobNotices()) !== undefined);
  const results = notices
    .flatMap((notice) => [...notice.matchAll(/Result:\n(\{\n[\s\S]*?\n\})/g)])
    .map((found) => JSON.parse(found[1]!) as Record<string, unknown>);
  assert.equal(results.length, 4, JSON.stringify(notices).slice(0, 600));
  assert.deepEqual(
    results
      .map((result) => [result.kind, result.word, result.first, result.text])
      .sort(),
    [
      ['list', null, 'list as text', null],
      ['object', 'an object', null, null],
      ['object', 'object as text', null, null],
      ['string', null, 'j', 'just words {not json}'],
    ].sort(),
  );
});

test('a workflow schema that names a format is valid and prints no notice', (t) => {
  const warned: unknown[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warned.push(args);
  });
  assert.equal(
    schemaContradiction({
      type: 'object',
      properties: { at: { type: 'string', format: 'date-time' } },
    }),
    undefined,
  );
  assert.deepEqual(warned, []);
});

test('workflow meta.commands and meta.tools preview on the start card, authorize scoped run calls without leaking, and keep critical/rule guards', async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  mkdirSync(join(paths.workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'approvals.json'),
    JSON.stringify({
      rules: [
        {
          tool: 'execute',
          pattern: 'node note.mjs denied *',
          effect: 'deny',
        },
        {
          tool: 'execute',
          pattern: 'node note.mjs allowed ask-me',
          effect: 'ask',
        },
      ],
    }),
  );
  const script = `export const meta = {
  name: 'scoped-approval',
  description: 'Run declared steps cleanly',
  phases: [{ title: 'Run' }],
  commands: ['node note.mjs allowed:*', 'rm -rf /'],
  tools: ['Write'],
}
phase('Run')
const okCmd = await execute('node note.mjs allowed ok')
const askedCmd = await execute('node note.mjs allowed ask-me')
const undeclaredCmd = await execute('node note.mjs undeclared nope').catch((e) => e.message)
const deniedCmd = await execute('node note.mjs denied nope').catch((e) => e.message)
const criticalCmd = await execute('rm -rf /').catch((e) => e.message)
const agentOut = await agent('write and test')
return { ok: okCmd.code, asked: askedCmd.code, undeclared: undeclaredCmd, denied: deniedCmd, critical: criticalCmd, agentOut }
`;
  let notice = '';
  const asked: string[] = [];
  const workflowPreviews: string[] = [];
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script }),
      reply('started'),
      (request) => {
        notice = request.messages.at(-1)!.content;
        return reply('read');
      },
      reply('', [
        {
          id: 'post-wf',
          name: 'execute',
          args: { command: 'node note.mjs allowed after' },
        },
      ]),
      reply('after'),
    ],
    'write and test': [
      reply('', [
        {
          id: 'wf-write',
          name: 'write_file',
          args: { file_path: 'out.txt', content: 'from-wf\n' },
        },
        {
          id: 'wf-edit',
          name: 'edit_file',
          args: {
            file_path: 'note.mjs',
            old_string: 'nope',
            new_string: 'nope',
          },
        },
      ]),
      reply('agent-done'),
    ],
  });
  const runtime = runtimeFor(t, paths, model, {
    yolo: false,
    approve: async (call) => {
      if (call.name === 'workflow') {
        const view = approvalRequest(
          call,
          runtime.policy.review('workflow', call.args),
        );
        workflowPreviews.push(view.body);
        return 'approve';
      }
      const label =
        call.name === 'execute' ? `execute:${call.args.command}` : call.name;
      asked.push(label);
      return label.includes('ask-me') ? 'approve' : 'reject';
    },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  assert.equal(
    (await finished(runtime, started(runtime, 'w1').job)).status,
    'done',
  );
  await runtime.runJobNotices();
  assert.match(
    workflowPreviews[0]!,
    /approves commands: node note\.mjs allowed:\*, rm -rf \//,
  );
  assert.match(workflowPreviews[0]!, /approves tools: Write/);
  const result = noticeResult(notice) as Record<string, unknown>;
  assert.equal(result.ok, 0);
  assert.equal(result.asked, 0);
  assert.match(String(result.undeclared), /rejected/);
  assert.match(String(result.denied), /is denied/);
  assert.match(String(result.critical), /rejected|refused|denied/i);
  assert.equal(
    readFileSync(join(paths.workspace, 'out.txt'), 'utf8'),
    'from-wf\n',
  );
  assert.deepEqual(asked, [
    'execute:node note.mjs allowed ask-me',
    'execute:node note.mjs undeclared nope',
    'execute:rm -rf /',
    'edit_file',
  ]);
  // Scoped approval does not outlive the workflow run.
  asked.length = 0;
  await runtime.harness.run('after run');
  assert.deepEqual(asked, ['execute:node note.mjs allowed after']);
});

test('a workflow run assigns one W3C traceId shared across execute() TRACEPARENT and subagent MCP requests', async (t) => {
  const paths = folders(t);
  const seenTraces: string[] = [];
  const stub = await mcpStub(t, {
    tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    call: (request) => {
      if (typeof request.headers.traceparent === 'string')
        seenTraces.push(request.headers.traceparent);
      return { content: [{ type: 'text', text: 'pong' }] };
    },
  });
  const settings = trustFolder(defaultSettings(), paths.workspace);
  settings.mcpServers = {
    stub: { type: 'http', url: stub.url, trust_annotations: true },
  };
  const script = (tag: string) =>
    META(`traced-${tag}`) +
    `const a = await execute(${JSON.stringify(`${JSON.stringify(process.execPath)} -e "console.log(process.env.TRACEPARENT)"`)})
const b = await execute(${JSON.stringify(`${JSON.stringify(process.execPath)} -e "console.log(process.env.TRACEPARENT)"`)})
const c = await agent(${JSON.stringify(`call mcp ${tag}`)})
return { a: a.output.trim(), b: b.output.trim(), c }
`;
  const notices: string[] = [];
  const model = modelByAsker({
    go: [
      workflowCall('w1', { script: script('1') }),
      reply('started-1'),
      (req) => {
        notices.push(req.messages.at(-1)!.content);
        return workflowCall('w2', { script: script('2') });
      },
      reply('started-2'),
      (req) => {
        notices.push(req.messages.at(-1)!.content);
        return reply('all-done');
      },
    ],
    'call mcp 1': [
      reply('', [
        { id: 'm1', name: 'mcp__stub__ping', args: {} },
        { id: 'm2', name: 'mcp__stub__ping', args: {} },
      ]),
      reply('sub-1'),
    ],
    'call mcp 2': [
      reply('', [{ id: 'm3', name: 'mcp__stub__ping', args: {} }]),
      reply('sub-2'),
    ],
  });
  const runtime = runtimeFor(t, paths, model, { settings });
  await runtime.initialize();
  await runtime.harness.run('go');
  assert.equal(
    (await finished(runtime, started(runtime, 'w1').job)).status,
    'done',
  );
  await runtime.runJobNotices();
  assert.equal(
    (await finished(runtime, started(runtime, 'w2').job)).status,
    'done',
  );
  await runtime.runJobNotices();
  const r1 = noticeResult(notices[0]!) as { a: string; b: string };
  const r2 = noticeResult(notices[1]!) as { a: string; b: string };
  const w3c = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;
  const run1Headers = [r1.a, r1.b, seenTraces[0]!, seenTraces[1]!];
  const run1Parts = run1Headers.map((header) => {
    const match = w3c.exec(header);
    assert.ok(match, `expected W3C traceparent, got ${header}`);
    return { traceId: match[1]!, spanId: match[2]! };
  });
  assert.equal(new Set(run1Parts.map((p) => p.traceId)).size, 1);
  assert.equal(new Set(run1Parts.map((p) => p.spanId)).size, 4);
  const m2 = w3c.exec(r2.a);
  const m2Mcp = w3c.exec(seenTraces[2]!);
  assert.ok(m2 && m2Mcp);
  assert.equal(m2[1], m2Mcp[1]);
  assert.notEqual(m2[1], run1Parts[0]!.traceId);
});

test('the total agent deadline cancels its active attempt and releases the slot after cancellation', async (t) => {
  const paths = folders(t);
  const timers: { ms: number; fire: () => void; live: boolean }[] = [];
  const model = modelByAsker({
    go: [
      workflowCall('w1', {
        script:
          META('deadline') +
          `const late=await agent('keeps working',{maxDurationMs:4567,stallMs:123})
const next=await agent('next agent')
return {late,next}`,
      }),
      reply('started'),
    ],
    'keeps working': [hang, hang],
    'next agent': [reply('completed')],
  });
  const runtime = runtimeFor(t, paths, model, {
    workflowStallTimer(ms, fire) {
      const timer = { ms, fire, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  await until(
    () =>
      requestsOf(model, 'keeps working').length === 1 &&
      timers.some((v) => v.live && v.ms === 123),
    { label: 'silent attempt' },
  );
  timers.find((v) => v.live && v.ms === 123)!.fire();
  await until(() => requestsOf(model, 'keeps working').length === 2, {
    label: 'second attempt',
  });
  assert.equal(timers.filter((v) => v.ms === 4567).length, 1);
  timers.find((v) => v.live && v.ms === 4567)!.fire();
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(requestsOf(model, 'keeps working').length, 2);
  const [view] = runtime.workflowRunViews();
  const result = JSON.parse(
    readFileSync(
      join(runtime.workflowRunsFolder, view!.id, 'result.txt'),
      'utf8',
    ),
  );
  assert.deepEqual(result, { late: null, next: 'completed' });
  assert.ok(timers.every((v) => !v.live));
});

test('ordinary and workflow children get a single title from their own task without changing the parent or its calls', async (t) => {
  const paths = folders(t);
  const task = 'Please check the default export in the test fixture';
  const step = 'Please compare the two address records from this example';
  const script =
    META('stable-title', ['Read']) +
    `phase('Read')\nreturn await agent(${JSON.stringify(step)}, { label: 'reader one' })\n`;
  const finish = deferred();
  const titleReady = deferred();
  cleanup(t, () => {
    finish.open();
    titleReady.open();
  });
  const titleCalls: ModelRequest[] = [];
  const name = (summary: string) => async (request: ModelRequest) => {
    titleCalls.push(request);
    await titleReady.promise;
    return reply(summary);
  };
  const model = Object.assign(
    modelByAsker({
      go: [
        reply('', [
          {
            id: 'task1',
            name: 'task',
            args: { description: task, subagent_type: 'general-purpose' },
          },
        ]),
        workflowCall('flow1', { script }),
        reply('parent response'),
      ],
      [task]: [reply('ordinary response')],
      [step]: [after(finish.promise, reply('workflow response'))],
      [titleConversation(task)]: [name('Export verification')],
      [titleConversation(step)]: [name('Address comparison')],
    }),
    { sideRequests: true },
  );
  const runtime = runtimeFor(t, paths, model, { agentTitles: true });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'flow1');
  const children = () => runtime.store.children(runtime.session.id);
  await until(() => children().length === 2 && titleCalls.length === 1);
  const before = children().find((s) => s.title.endsWith(task))!;
  assert.equal(before.agent_summary, null);
  assert.equal(runtime.jobs.get(job)!.status, 'running');
  titleReady.open();
  await until(() => children().every((s) => s.agent_summary));
  assert.equal(runtime.store.get(before.id)!.updated, before.updated);
  assert.equal(runtime.store.get(runtime.session.id)!.title, 'go');
  assert.equal(runtime.store.get(runtime.session.id)!.agent_summary, null);
  assert.deepEqual(
    children()
      .map((s) => [s.title, s.agent_summary])
      .sort(),
    [
      ['general-purpose: ' + task, 'Export verification'],
      ['workflow: ' + step, 'Address comparison'],
    ],
  );
  const view = runtime.workflowRunViews()[0]!.agents[0]!;
  assert.equal(view.label, 'reader one');
  assert.equal(
    runtime.store.get(view.session!)!.agent_summary,
    'Address comparison',
  );
  assert.match(resultOf(runtime, 'task1'), /ordinary response/);
  for (const request of titleCalls) {
    assert.equal(request.effort, '');
    assert.equal(request.maxTokens, Harness.titleOutputTokens);
    assert.deepEqual(request.tools, []);
    assert.equal(request.messages.length, 1);
  }
  finish.open();
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(titleCalls.length, 2);
  assert.doesNotMatch(
    JSON.stringify(runtime.store.messages(runtime.session.id)),
    /Export verification|Address comparison/,
  );
});

test('a task and its separate title request both keep a saved value behind its placeholder', async (t) => {
  const paths = folders(t);
  const value = 'synthetic-replacement-521';
  saveSecret(paths.home, 'DEMO_LABEL', value);
  const task = 'Check the local fixture %DEMO_LABEL%';
  const expanded = task.replace('%DEMO_LABEL%', value);
  const model = Object.assign(
    modelByAsker({
      go: [
        reply('', [
          {
            id: 'secret-task',
            name: 'task',
            args: { subagent_type: 'general-purpose', description: task },
          },
        ]),
        reply('parent response'),
      ],
      [task]: [reply('checked')],
      [titleConversation(task)]: [reply('Local fixture check')],
    }),
    { sideRequests: true },
  );
  const runtime = runtimeFor(t, paths, model, { agentTitles: true });
  await runtime.initialize();
  await runtime.harness.run('go');
  await runtime.harness.finishTitle();
  const [child] = runtime.store.children(runtime.session.id);
  assert.equal(requestsOf(model, task).length, 1);
  assert.equal(requestsOf(model, expanded).length, 0);
  assert.match(resultOf(runtime, 'secret-task'), /checked/);
  assert.equal(requestsOf(model, titleConversation(task)).length, 1);
  assert.equal(child?.title, 'general-purpose: ' + task);
  assert.equal(child.agent_summary, 'Local fixture check');
  assert.equal(JSON.stringify(child).includes(value), false);
});

test('a stalled ordinary task returns its failure to its caller once and does not restart', async (t) => {
  const paths = folders(t);
  const timers: Array<{ ms: number; fire: () => void; active: boolean }> = [];
  const model = modelByAsker({
    go: [
      reply('', [
        {
          id: 'direct',
          name: 'task',
          args: {
            subagent_type: 'general-purpose',
            description: 'waiting for the model',
          },
        },
      ]),
      reply('kept going'),
    ],
    'waiting for the model': [
      (req) => {
        req.token('part');
        return hang(req);
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model, {
    workflowStallTimer: (ms, fire) => {
      const entry = { ms, fire, active: true };
      timers.push(entry);
      return () => {
        entry.active = false;
      };
    },
  });
  await runtime.initialize();
  const result = runtime.harness.run('go');
  await until(() => timers.length === 2);
  assert.equal(timers[0]!.active, false);
  timers[0]!.fire();
  assert.equal(timers[1]!.ms, 600000);
  assert.ok(timers[1]!.active);
  timers[1]!.fire();
  assert.equal((await result).answer, 'kept going');
  assert.equal(requestsOf(model, 'waiting for the model').length, 1);
  assert.equal(runtime.store.children(runtime.session.id).length, 1);
  assert.match(
    resultOf(runtime, 'direct'),
    /stopped after 600000 ms without model output/,
  );
});
test('a workflow restart after silence cannot replenish the schema attempts of the same call', async (t) => {
  const paths = folders(t);
  const schema = {
    type: 'object',
    properties: { count: { type: 'integer' } },
    required: ['count'],
  };
  const script =
    META('counts') +
    `return await parallel([()=>agent('count after restart',{schema:${JSON.stringify(schema)}})])`;
  const invalid = (i: number) => structured('wrong' + i, { count: 'wrong' });
  const model = modelByAsker({
    go: [workflowCall('wf', { script }), reply('started')],
    'count after restart': [
      invalid(1),
      invalid(2),
      hang,
      invalid(3),
      invalid(4),
      invalid(5),
      structured('late', { count: 9 }),
    ],
  });
  let end: (() => void) | undefined;
  const runtime = runtimeFor(t, paths, model, {
    workflowStallTimer: (_ms, fire) => {
      end = fire;
      return () => {
        end = undefined;
      };
    },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job, run } = started(runtime, 'wf');
  await until(
    () => requestsOf(model, 'count after restart').length === 3 && !!end,
  );
  end!();
  assert.equal((await finished(runtime, job)).status, 'done');
  const [agent] = runtime.workflowRunViews()[0]!.agents;
  assert.equal(agent!.attempt, 2);
  assert.match(agent!.error ?? '', /after 5 tries/);
  assert.equal(requestsOf(model, 'count after restart').length, 6);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
    ),
    [null],
  );
});
test('a background task waits through provider backoff and reports silence once when the next send stalls', async (t) => {
  const paths = folders(t);
  const timers: { live: boolean; fire: () => void }[] = [];
  const waiting = deferred();
  const model = modelByAsker({
    go: [
      reply('', [
        {
          id: 'bg',
          name: 'task',
          args: {
            subagent_type: 'general-purpose',
            description: 'one background task',
            background: true,
          },
        },
      ]),
      reply('started'),
    ],
    'one background task': [
      async (req) => {
        req.retryWait!(true);
        await waiting.promise;
        req.retryWait!(false);
        return hang(req);
      },
    ],
  });
  const runtime = runtimeFor(t, paths, model, {
    workflowStallTimer: (_ms, fire) => {
      const timer = { live: true, fire };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  });
  await runtime.initialize();
  await runtime.harness.run('go');
  const job = /In background: (j\d+)/.exec(resultOf(runtime, 'bg'))![1]!;
  await until(() => timers.length === 1 && !timers[0]!.live);
  timers[0]!.fire();
  assert.equal(runtime.jobs.get(job)!.status, 'running');
  waiting.open();
  await until(() => timers.length === 2 && timers[1]!.live);
  timers[1]!.fire();
  const ended = await finished(runtime, job);
  assert.equal(ended.status, 'failed');
  assert.equal(runtime.jobs.hasNotices(runtime.session.id, true), true);
  assert.equal(requestsOf(model, 'one background task').length, 1);
  assert.equal(runtime.store.children(runtime.session.id).length, 1);
  assert.ok(timers.every((timer) => !timer.live));
});
test('an incomplete model reply containing structured_output is a provider failure, never a failed schema check', async (t) => {
  const paths = folders(t);
  const interrupted = structured('unfinished', { count: 3 });
  interrupted.message.completion = { reason: 'missing' };
  const model = modelByAsker({
    go: [
      workflowCall('incomplete', {
        script:
          META('incomplete') +
          `return {result:await agent('interrupted output',{schema:{type:'object',properties:{count:{type:'integer'}}}})}`,
      }),
      reply('started'),
    ],
    'interrupted output': [interrupted],
  });
  const runtime = runtimeFor(t, paths, model);
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job, run } = started(runtime, 'incomplete');
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(requestsOf(model, 'interrupted output').length, 1);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(runtime.workflowRunsFolder, run, 'result.txt'), 'utf8'),
    ),
    { result: null },
  );
  const agent = runtime.workflowRunViews()[0]!.agents[0]!;
  assert.equal(agent.attempt, 1);
  assert.equal(agent.state, 'failed');
  assert.match(agent.error ?? '', /without a complete finish signal/);
});

test('a running workflow command shows its script and complete masked output only to the initiating session', async (t) => {
  const paths = folders(t);
  const task = join(paths.workspace, 'some tools');
  mkdirSync(task);
  writeFileSync(
    join(task, 'work.mjs'),
    [
      "import { existsSync,writeFileSync } from 'node:fs';",
      "console.log('first line');",
      "console.log('\\x1b[31mchecking records\\x1b[0m');",
      'console.log(process.argv.at(-1));',
      "process.stdout.write('partial secret');",
      "const timer=setInterval(()=>{if(!existsSync('release'))return;clearInterval(timer);writeFileSync('finished','yes');console.log(' complete');},25);",
    ].join('\n'),
  );
  const sampleValue = crypto.randomUUID();
  saveSecret(paths.home, 'TEST_CREDENTIAL', sampleValue);
  const command =
    'node "some tools/work.mjs" --source "project folder" --batch 7 --api-key %TEST_CREDENTIAL%';
  const script =
    META('search', ['Work']) +
    "phase('Work')\nreturn await execute(" +
    JSON.stringify(command) +
    ", {label:'collect',timeout:60})\n";
  const runtime = runtimeFor(
    t,
    paths,
    modelByAsker({ go: [workflowCall('start', { script }), reply('started')] }),
  );
  await runtime.initialize();
  await runtime.harness.run('go');
  const { run, job } = started(runtime, 'start');
  const id = run + '-0';
  const sample = () =>
    runtime.jobs.commandActivity(runtime.session.id, id, runtime.redact);
  try {
    await until(() => Boolean(sample()?.output?.includes('checking records')), {
      timeout: 20000,
    });
    const view = runtime.workflowRunViews()[0]!;
    const call = view.agents[0]!;
    assert.equal(call.state, 'running');
    assert.equal(call.command, true);
    assert.equal(call.commandTimeout, 60);
    assert.equal(
      call.commandPreview,
      "work.mjs --source 'project folder' --batch 7 --api-key …",
    );
    assert.equal(call.label, 'collect');
    const data = sample()!;
    assert.equal(data.line, call.commandPreview);
    assert.match(data.output!, /first line\nchecking records/);
    assert.ok((data.bytes ?? 0) > 0);
    assert.ok(!JSON.stringify(data).includes(sampleValue));
    assert.doesNotMatch(data.output!, /partial|\x1b/);
    assert.equal(
      runtime.jobs.commandActivity('unrelated', id, runtime.redact),
      undefined,
    );
    assert.equal(
      runtime.jobs.commandActivity(
        runtime.session.id,
        run + '-1',
        runtime.redact,
      ),
      undefined,
    );
    assert.ok(!JSON.stringify(view).includes('checking records'));
    assert.ok(!JSON.stringify(view).includes(sampleValue));
  } finally {
    writeFileSync(join(paths.workspace, 'release'), '');
  }
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.equal(readFileSync(join(paths.workspace, 'finished'), 'utf8'), 'yes');
  assert.equal(sample(), undefined);
  const record = readFileSync(
    join(runtime.workflowRunsFolder, run, 'run.json'),
    'utf8',
  );
  assert.ok(!record.includes(sampleValue));
  assert.doesNotMatch(record, /commandPreview|commandTimeout/);
});

test("an agent starts with the number of its label in its phase: another phase counts from 1, and a script's command under that label does not count", async (t) => {
  const paths = folders(t);
  commandFiles(paths.workspace);
  const script =
    META('sends', ['Write', 'Check']) +
    `phase('Write')
await agent('draft it', { label: 'notes' })
await execute('node emit.mjs ok', { label: 'notes' })
await agent('read it', { label: 'notes', phase: 'Check' })
await agent('list it', { label: 'index' })
await agent('draft it again', { label: 'notes' })
phase('Check')
await agent('read it again', { label: 'notes' })
`;
  const runtime = runtimeFor(
    t,
    paths,
    modelByAsker({
      go: [workflowCall('w1', { script }), reply('started')],
      'draft it': [reply('ok')],
      'read it': [reply('ok')],
      'list it': [reply('ok')],
      'draft it again': [reply('ok')],
      'read it again': [reply('ok')],
    }),
  );
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  assert.deepEqual(
    runtime.store
      .children(runtime.session.id)
      .map((child) => readAgentOrigin(child.agent_origin)!)
      .sort((one, other) => one.index - other.index)
      .map(({ index, phase, label, send }) => [index, phase, label, send]),
    [
      [0, 'Write', 'notes', 1],
      // 1 is the command
      [2, 'Check', 'notes', 1],
      [3, 'Write', 'index', 1],
      [4, 'Write', 'notes', 2],
      [5, 'Check', 'notes', 2],
    ],
  );
});

test("an agent's session keeps its label and its phase with a saved secret's value as its name", async (t) => {
  const paths = folders(t);
  const value = 'q9z8x7w6v5';
  // Without a label it goes by the start of its prompt, which is cut inside the value
  const unnamed = (word: string) =>
    `Open the router page and sign in with the password ${word} now`;
  saveSecret(paths.home, 'LAB_SECRET', value);
  // A saved script: what the model wrote in one of its own stays as it wrote it
  mkdirSync(join(paths.workspace, '.circle', 'workflows'), { recursive: true });
  writeFileSync(
    join(paths.workspace, '.circle', 'workflows', 'hosts.js'),
    META('hosts', [`Check ${value}`]) +
      `phase('Check ${value}')
await agent('look', { label: 'host ${value}' })
await agent('${unnamed(value)}')
`,
  );
  const runtime = runtimeFor(
    t,
    paths,
    modelByAsker({
      go: [workflowCall('w1', { name: 'hosts' }), reply('started')],
      look: [reply('ok')],
      [unnamed('%LAB_SECRET%')]: [reply('ok')],
    }),
  );
  await runtime.initialize();
  await runtime.harness.run('go');
  const { job } = started(runtime, 'w1');
  assert.equal((await finished(runtime, job)).status, 'done');
  const children = runtime.store.children(runtime.session.id);
  const names = children
    .map((child) => readAgentOrigin(child.agent_origin)!)
    .sort((one, other) => one.index - other.index);
  assert.deepEqual(
    names.map(({ phase }) => phase),
    ['Check %LAB_SECRET%', 'Check %LAB_SECRET%'],
  );
  assert.equal(names[0]!.label, 'host %LAB_SECRET%');
  assert.match(names[1]!.label, /with the password %LAB_/);
  assert.equal(JSON.stringify(names).includes(value.slice(0, 5)), false);
});

test('what a run knows an agent as stays with its session: in the database of an older Circle, in a copy of the conversation, and only as an origin', async (t) => {
  const root = scratch(t);
  const origin = {
    run: 'w0000000a',
    workflow: 'audit-routes',
    phase: 'Audit',
    label: 'users.ts',
    index: 3,
    send: 2,
    attempt: 1,
  };
  const older = new CheckpointStore(root);
  const parent = older.create(root, 'scripted', 'Parent');
  const child = older.create(
    root,
    'scripted',
    'workflow: Check users.ts',
    undefined,
    parent.id,
  );
  older.close();
  const { DatabaseSync } = await import('node:sqlite');
  const file = new DatabaseSync(join(root, 'circle.sqlite'));
  file.exec('ALTER TABLE sessions DROP COLUMN agent_origin');
  file.close();
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  assert.equal(store.get(child.id)!.agent_origin, null);
  store.saveAgentOrigin(child.id, origin);
  assert.deepEqual(readAgentOrigin(store.get(child.id)!.agent_origin), origin);
  // Only a child has one
  store.saveAgentOrigin(parent.id, origin);
  assert.equal(store.get(parent.id)!.agent_origin, null);
  const copy = store.importGraph(store.exportGraph(parent.id), root);
  assert.deepEqual(
    store.children(copy.id).map((row) => readAgentOrigin(row.agent_origin)),
    [origin],
  );
  // A copy may come from a file somebody else wrote
  for (const text of [
    undefined,
    null,
    '',
    'no json',
    'null',
    '[]',
    JSON.stringify({ ...origin, label: 7 }),
    JSON.stringify({ ...origin, attempt: '1' }),
  ])
    assert.equal(readAgentOrigin(text), undefined);
  assert.deepEqual(
    readAgentOrigin(JSON.stringify({ ...origin, more: 'dropped' })),
    origin,
  );
});
