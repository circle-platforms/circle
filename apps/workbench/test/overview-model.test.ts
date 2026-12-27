import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  PullRequestOverview,
  PullRequestSummary,
} from '../../desktop/src/workspace/pulls-types.ts';
import { contextUsage } from '../src/model/context-usage.ts';
import { keepLastPullRequests } from '../src/model/pull-requests.ts';
import {
  agentLabel,
  outputRows,
  overviewProgress,
  PLAN_STEPS_SHOWN,
  shownSteps,
  pendingFor,
  pullRequestAction,
  relativeTo,
  requestOrigin,
} from '../src/model/overview.ts';
import type {
  AgentRecord,
  Interaction,
  Session,
  Todo,
} from '../src/model/types.ts';

const agent = (extra: Partial<AgentRecord> = {}): AgentRecord => ({
  id: 'a1',
  sessionId: 's1',
  name: 'general-purpose: clean the build and rebuild',
  description: 'general-purpose: clean the build and rebuild',
  status: 'running',
  model: 'm',
  tokens: 0,
  messages: [],
  ...extra,
});
const session = (id: string, extra: Partial<Session> = {}) =>
  ({
    id,
    title: id,
    messages: [{ id: 'm', role: 'user', text: 'x' }],
    queue: [],
    state: 'idle',
    todos: [],
    ...extra,
  }) as unknown as Session;
const task = (id: string, state: string, parent = 's1'): AgentRecord =>
  agent({
    id,
    sessionId: parent,
    resourceSessionId: id,
    name: `task ${id}`,
    description: `task ${id}`,
    status: 'running',
    task: {
      id: `t-${id}`,
      attempt: 1,
      state: state as NonNullable<AgentRecord['task']>['state'],
      access: 'write',
      baseline: 'b',
    },
  });

test('a subagent title reads as a name and what it was sent to do', () => {
  assert.deepEqual(agentLabel(agent()), {
    name: 'general-purpose',
    detail: 'clean the build and rebuild',
  });
  // Long titles keep one line of detail.
  assert.equal(
    agentLabel(agent({ name: 'explore: find\n  every   call' })).detail,
    'find every call',
  );
  // A name with no type prefix falls back to a separate description.
  assert.deepEqual(
    agentLabel(agent({ name: 'explore', description: 'Find reconnect tests' })),
    { name: 'explore', detail: 'Find reconnect tests' },
  );
  assert.deepEqual(
    agentLabel(agent({ name: 'explore', description: 'explore' })),
    {
      name: 'explore',
      detail: '',
    },
  );
  // A task keeps its own name and has no separate detail.
  assert.deepEqual(agentLabel(task('x', 'running')), {
    name: 'task x',
    detail: '',
  });
});

test("a workflow's agent goes by the name its script gave it, with the run and phase it belongs to", () => {
  const one = agent({
    name: 'workflow: Check src/routes/users.ts\n for missing checks',
    description: 'workflow: Check src/routes/users.ts\n for missing checks',
    workflow: {
      run: 'w0000000a',
      name: 'audit-routes',
      phase: 'Audit',
      label: 'users.ts',
      index: 4,
      place: 2,
      attempt: 1,
    },
  });
  assert.deepEqual(agentLabel(one), {
    name: 'users.ts #2',
    detail: 'Check src/routes/users.ts for missing checks',
    place: 'audit-routes › Audit',
  });
  // A name that says what the agent is doing says so only while it is
  const doing = (status: AgentRecord['status']) =>
    agentLabel(
      agent({
        status,
        workflow: { ...one.workflow!, label: '正在审核 06 号' },
      }),
    ).name;
  assert.equal(doing('running'), '正在审核 06 号 #2');
  assert.equal(doing('completed'), '审核 06 号 #2');
  // Its request says the same; another subagent's keeps the name the core gave it
  const origin = { agent: 'a1', name: 'workflow' };
  assert.equal(
    requestOrigin({ origin }, [one]),
    'audit-routes › Audit · users.ts #2',
  );
  assert.equal(requestOrigin({ origin }, [agent()]), 'workflow');
  assert.equal(requestOrigin({ origin }, []), 'workflow');
  assert.equal(requestOrigin({ origin: { name: 'hook' } }, [one]), 'hook');
  assert.equal(requestOrigin({}, [one]), undefined);
});

test('in progress lists the plan step, running subagents and tasks that are not finished', () => {
  const todos: Todo[] = [
    { id: '1', text: 'trace', status: 'completed' },
    { id: '2', text: 'add a test', status: 'running' },
    { id: '3', text: 'run the suite', status: 'pending' },
  ];
  const top = session('s1', { todos });
  const sessions = [
    top,
    session('t1'),
    session('t2'),
    session('t3'),
    session('t4'),
  ];
  const agents = [
    agent({ id: 'a1' }),
    agent({ id: 'a2', status: 'completed' }),
    agent({ id: 'a3', sessionId: 'other' }),
    task('t1', 'running'),
    task('t2', 'needs_review'),
    task('t3', 'succeeded'),
    task('t4', 'failed'),
  ];
  const progress = overviewProgress(top, sessions, agents);
  assert.deepEqual(
    progress.plan && {
      ...progress.plan,
      current: progress.plan.current?.text,
      steps: progress.plan.steps.map((step) => step.text),
    },
    {
      done: 1,
      total: 3,
      current: 'add a test',
      steps: ['trace', 'add a test', 'run the suite'],
      shown: { start: 0, end: 3 },
    },
  );
  assert.deepEqual(
    progress.agents.map((item) => item.id),
    ['a1'],
  );
  assert.deepEqual(
    progress.tasks.map((item) => item.session.id).sort(),
    ['t1', 't2'],
    'a finished or failed task is not in progress, a task that needs review is',
  );
  assert.equal(overviewProgress(session('s9'), sessions, agents).plan, null);
});

test('a long plan shows five steps folded, the current one two from the top where it can', () => {
  assert.equal(PLAN_STEPS_SHOWN, 5);
  // Short plans show whole
  assert.deepEqual(shownSteps(4, 3), { start: 0, end: 4 });
  // Early in a long plan: from the top
  assert.deepEqual(shownSteps(9, 0), { start: 0, end: 5 });
  assert.deepEqual(shownSteps(9, 1), { start: 0, end: 5 });
  // In the middle: two done steps above the current one, two to come below it
  assert.deepEqual(shownSteps(9, 4), { start: 2, end: 7 });
  // Near the end: the last five
  assert.deepEqual(shownSteps(9, 8), { start: 4, end: 9 });
  const todos: Todo[] = Array.from({ length: 9 }, (_, index) => ({
    id: String(index),
    text: 'step ' + index,
    status: index < 4 ? 'completed' : index === 4 ? 'running' : 'pending',
  }));
  const s = session('s1', { todos });
  const plan = overviewProgress(s, [s], []).plan!;
  assert.equal(plan.steps.length, 9);
  assert.deepEqual(
    plan.steps.slice(plan.shown.start, plan.shown.end).map((step) => step.text),
    ['step 2', 'step 3', 'step 4', 'step 5', 'step 6'],
  );
});

test('the plan step in progress falls back to the next pending one', () => {
  const s = session('s1', {
    todos: [
      { id: '1', text: 'done', status: 'completed' },
      { id: '2', text: 'next', status: 'pending' },
    ],
  });
  assert.equal(overviewProgress(s, [s], []).plan?.current?.text, 'next');
});

test('a plan whose every step is done is not in progress', () => {
  const s = session('s1', {
    todos: [
      { id: '1', text: 'trace', status: 'completed' },
      { id: '2', text: 'fix', status: 'completed' },
    ],
  });
  assert.equal(overviewProgress(s, [s], []).plan, null);
  // What the card counts then: a subagent at work, and no plan.
  const progress = overviewProgress(s, [s], [agent({ id: 'a1' })]);
  assert.equal(progress.plan, null);
  assert.deepEqual(
    progress.agents.map((item) => item.id),
    ['a1'],
  );
});

test('a waiting subagent is matched to the request it made', () => {
  const asked = {
    id: 'i1',
    status: 'pending',
    sessionId: 's1',
    kind: 'approval',
    title: 'execute',
    command: 'rm -rf dist',
    origin: { agent: 'a1', name: 'general-purpose' },
  } as unknown as Interaction;
  const answered = {
    ...asked,
    id: 'i2',
    status: 'recorded',
  } as unknown as Interaction;
  const other = {
    ...asked,
    id: 'i3',
    origin: { agent: 'a2' },
  } as unknown as Interaction;
  assert.equal(pendingFor('a1', [answered, other, asked])?.id, 'i1');
  assert.equal(pendingFor('a1', [answered, other]), undefined);
});

test('paths in the outputs are relative to the folder, on either kind of slash', () => {
  assert.equal(relativeTo('/work/orbit/src/a.ts', '/work/orbit'), 'src/a.ts');
  assert.equal(relativeTo('/work/orbit/src/a.ts', '/work/orbit/'), 'src/a.ts');
  assert.equal(
    relativeTo('/work/other/a.ts', '/work/orbit'),
    '/work/other/a.ts',
  );
  // A Windows folder and path differ in slash and in a drive letter's case.
  assert.equal(
    relativeTo('C:\\Users\\me\\orbit\\src\\a.ts', 'c:\\Users\\me\\orbit'),
    'src/a.ts',
  );
  assert.equal(
    relativeTo('c:/Users/me/orbit/src/a.ts', 'C:\\Users\\me\\orbit\\'),
    'src/a.ts',
  );
  assert.equal(
    relativeTo('C:\\Users\\me\\orbit-two\\a.ts', 'C:\\Users\\me\\orbit'),
    'C:/Users/me/orbit-two/a.ts',
    'a sibling folder with the same prefix is not inside the folder',
  );
  assert.equal(relativeTo('src\\a.ts'), 'src/a.ts');

  const rows = outputRows(
    [
      { path: '/w/src/client.ts', kind: 'modified', at: '', diff: {} as never },
      {
        path: '/w/tests/new.test.ts',
        kind: 'added',
        at: '',
        diff: {} as never,
      },
      { path: '/w/old.ts', kind: 'deleted', at: '', diff: {} as never },
    ],
    '/w',
  );
  assert.deepEqual(
    rows.map((row) => [row.path, row.name, row.folder, row.letter]),
    [
      ['src/client.ts', 'client.ts', 'src', 'M'],
      ['tests/new.test.ts', 'new.test.ts', 'tests', 'A'],
      ['old.ts', 'old.ts', '', 'D'],
    ],
  );
  assert.deepEqual(outputRows(undefined), []);
});

const pull = (extra: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  number: 1,
  title: 't',
  url: 'https://github.com/a/b/pull/1',
  state: 'open',
  draft: true,
  headRef: 'feat',
  ...extra,
});
const overview = (
  git: Partial<PullRequestOverview['git']>,
  extra: Partial<PullRequestOverview> = {},
): PullRequestOverview => ({
  git: {
    repository: true,
    branch: 'feat',
    defaultBranch: 'main',
    github: 'a/b',
    files: 0,
    additions: 0,
    deletions: 0,
    ahead: 0,
    unpushed: 0,
    ...git,
  },
  access: 'ready',
  current: null,
  recent: [],
  ...extra,
});

test('the changes card offers to create a pull request, update one, or nothing', () => {
  assert.equal(pullRequestAction(undefined), null);
  // Nothing in the branch to put in a pull request.
  assert.equal(pullRequestAction(overview({})), null);
  assert.equal(pullRequestAction(overview({ files: 2 })), 'create');
  assert.equal(
    pullRequestAction(overview({ ahead: 1, unpushed: 1 })),
    'create',
  );
  // Already committed and pushed, already has one: nothing to do.
  assert.equal(
    pullRequestAction(overview({ ahead: 1 }, { current: pull() })),
    null,
  );
  assert.equal(
    pullRequestAction(overview({ files: 1, ahead: 1 }, { current: pull() })),
    'update',
  );
  assert.equal(
    pullRequestAction(overview({ ahead: 2, unpushed: 1 }, { current: pull() })),
    'update',
  );
  // On the default branch, work not committed or not pushed is offered as a new pull
  // request (the skill moves it to a branch first); a detached HEAD has no branch.
  assert.equal(
    pullRequestAction(overview({ branch: 'main', files: 3 })),
    'create',
  );
  assert.equal(
    pullRequestAction(overview({ branch: 'main', ahead: 0, unpushed: 2 })),
    'create',
  );
  assert.equal(pullRequestAction(overview({ branch: 'main' })), null);
  assert.equal(pullRequestAction(overview({ branch: '', files: 3 })), null);
  for (const access of [
    'missing',
    'signed-out',
    'unreachable',
    'unavailable',
  ] as const)
    assert.equal(pullRequestAction(overview({ files: 3 }, { access })), null);
});

test('a read GitHub did not answer keeps the pull requests the last read of the branch found', () => {
  const read = overview(
    { files: 2, ahead: 1 },
    {
      current: pull({ number: 186 }),
      recent: [pull({ number: 181, state: 'merged' })],
    },
  );
  const offline = overview({ files: 3, ahead: 1 }, { access: 'unreachable' });
  const kept = keepLastPullRequests(read, offline);
  assert.equal(kept.access, 'ready');
  assert.equal(kept.current?.number, 186);
  assert.deepEqual(
    kept.recent.map((item) => item.number),
    [181],
  );
  assert.equal(kept.git.files, 3, "the repository's numbers are the new ones");
  assert.equal(
    pullRequestAction(kept),
    'update',
    "the button still offers to update the branch's pull request",
  );
  // Read again offline, it stays.
  assert.equal(keepLastPullRequests(kept, offline).current?.number, 186);
  // Nothing to keep, or another branch: what the read says.
  assert.equal(keepLastPullRequests(undefined, offline), offline);
  const elsewhere = overview({ branch: 'other' }, { access: 'unreachable' });
  assert.equal(keepLastPullRequests(read, elsewhere), elsewhere);
  // A read that answered replaces what was kept, signed out included.
  const out = overview({}, { access: 'signed-out' });
  assert.equal(keepLastPullRequests(read, out), out);
  const fresh = overview({ files: 1 }, { current: null });
  assert.equal(keepLastPullRequests(read, fresh), fresh);
  // A host that answers nothing is not a read to merge.
  assert.equal(
    keepLastPullRequests(read, undefined as unknown as PullRequestOverview),
    undefined,
  );
});

test("context usage reads the terminal footer's numbers, and its tokens are the window's fill", () => {
  const unknown = contextUsage({ meters: undefined });
  assert.deepEqual(unknown, {
    percent: null,
    level: '',
    fill: 'N/A',
    cost: 'N/A',
    cache: 'N/A',
  });
  const meters = {
    input: 12_300,
    output: 1200,
    cacheRead: 6150,
    cost: '$0.04',
    contextInput: 14_100,
    contextWindow: 128_000,
  };
  const usage = contextUsage({ meters });
  // What the last answer left in the window, of the model's window: not what the whole
  // session sent and received.
  assert.equal(usage.fill, '14.1k / 128.0k');
  assert.equal(Math.round(usage.percent!), 11);
  assert.equal(usage.cost, '$0.04');
  assert.equal(usage.cache, '50.0%');
  assert.equal(usage.level, '');
  assert.equal(
    contextUsage({ meters: { ...meters, contextInput: 90_000 } }).level,
    'high',
  );
  assert.equal(
    contextUsage({ meters: { ...meters, contextInput: 120_000 } }).level,
    'full',
  );
  assert.equal(
    contextUsage({ meters: { ...meters, contextWindow: 1_048_576 } }).fill,
    '14.1k / 1.0M',
  );
  assert.equal(
    contextUsage({ meters: { ...meters, contextWindow: null } }).fill,
    '14.1k / N/A',
  );
  assert.equal(
    contextUsage({ meters: { ...meters, contextInput: null } }).fill,
    'N/A',
  );
});
