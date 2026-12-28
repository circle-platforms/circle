import assert from 'node:assert/strict';
import fs, { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripAnsi } from '../src/ink/string_width.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { workflowPageState } from '../src/tui/workflow_page.js';
import {
  savedRuns,
  type RunRecord,
  type WorkflowRunView,
} from '../src/workflows.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

// The runs that a project's folder keeps, and when their records are read

const record = (id: string, sessionId: string, started: number): RunRecord => ({
  id,
  sessionId,
  name: 'kept ' + id,
  description: 'A run that ended',
  status: 'done',
  phases: [{ title: 'Work' }],
  agents: [
    {
      index: 0,
      label: 'agent of ' + id,
      phase: 'Work',
      state: 'done',
      attempt: 1,
      endings: [],
      tokens: 5,
    },
  ],
  logs: [],
  started,
  ended: started + 1,
  script: 'kept.js',
  scriptFile: 'kept.js',
});
/** Puts a record in its place as a run does: another file under the same name. */
function keep(root: string, run: RunRecord): void {
  const path = join(root, run.id, 'run.json');
  mkdirSync(join(root, run.id), { recursive: true });
  writeFileSync(path + '.tmp', JSON.stringify(run));
  renameSync(path + '.tmp', path);
}
/** The records read since it was last asked. */
function recordsRead(t: TestContext): () => number {
  let count = 0;
  const { readFileSync } = fs;
  fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
    if (String(args[0]).endsWith('run.json')) count++;
    return readFileSync(...args);
  }) as typeof readFileSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.readFileSync = readFileSync;
    syncBuiltinESMExports();
  });
  return () => {
    const since = count;
    count = 0;
    return since;
  };
}

test('only the records that changed are read again, and what comes back is what the folder holds', (t) => {
  const root = scratch(t, 'circle-kept-runs-');
  const reads = recordsRead(t);
  for (let n = 0; n < 6; n++)
    keep(root, record('w' + n, n % 2 ? 'mine' : 'theirs', n));
  mkdirSync(join(root, 'empty'));
  writeFileSync(join(root, 'a file'), '');
  const read = new Map();
  const both = (sessionId: string) => {
    reads();
    const kept = savedRuns(root, sessionId, read);
    const count = reads();
    assert.deepEqual(kept, savedRuns(root, sessionId));
    return { ids: kept.map((run) => run.id), count };
  };
  assert.deepEqual(both('mine'), { ids: ['w5', 'w3', 'w1'], count: 6 });
  assert.deepEqual(both('mine'), { ids: ['w5', 'w3', 'w1'], count: 0 });
  // Another conversation's records are not held, only whose they are
  assert.deepEqual(both('theirs'), { ids: ['w4', 'w2', 'w0'], count: 3 });
  assert.deepEqual(both('mine').count, 0);

  // As long as before, and put there at once
  keep(root, { ...record('w3', 'mine', 3), status: 'done', name: 'KEPT w3' });
  reads();
  const [, changed] = savedRuns(root, 'mine', read);
  assert.equal(changed!.name, 'KEPT w3');
  assert.equal(reads(), 1);
  keep(root, record('w6', 'mine', 6));
  rmSync(join(root, 'w1'), { recursive: true });
  keep(root, record('w5', 'theirs', 5));
  assert.deepEqual(both('mine'), { ids: ['w6', 'w3'], count: 2 });

  // One that cannot be read is tried again
  writeFileSync(join(root, 'w6', 'run.json'), '{"id": "w6"');
  assert.deepEqual(both('mine'), { ids: ['w3'], count: 1 });
  assert.deepEqual(both('mine'), { ids: ['w3'], count: 1 });
  keep(root, record('w6', 'mine', 6));
  assert.deepEqual(both('mine'), { ids: ['w6', 'w3'], count: 1 });
  rmSync(root, { recursive: true });
  assert.deepEqual(both('mine'), { ids: [], count: 0 });
});

test("the page of a run started here reads no record; a kept run's page and the list of runs follow the folder", async (t) => {
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      userHome: root,
      settings,
      model: new ScriptedModel([]),
      headless: true,
      bundledExtensions: false,
    }),
  );
  cleanup(t, () => runtime.close());
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  cleanup(t, () => ui.input.close());
  ui.screen.render = () => {};
  ui.requestRender = () => {};
  app.runtime = runtime;
  const folder = runtime.workflowRunsFolder;
  const own = runtime.session.id;
  for (let n = 0; n < 4; n++) keep(folder, record('w' + n, own, n));
  const live: WorkflowRunView = {
    ...record('live', own, 9),
    status: 'running',
    ended: undefined,
  };
  ui.runtime.workflowRuns.set('live', { run: { view: live } });
  // The folder is looked at again once two seconds have gone by
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reads = recordsRead(t);
  const frame = (): string => {
    now += 3000;
    ui.repaint();
    return (ui.frameRows as string[]).map(stripAnsi).join('\n');
  };
  ui.openWorkflow('live');
  assert.match(frame(), /agent of live/);
  live.agents[0]!.label = 'renamed agent';
  assert.match(frame(), /renamed agent/);
  ui.handle({ type: 'key', key: 'down', char: '' });
  assert.equal(reads(), 0);

  ui.openWorkflow('w2');
  assert.match(frame(), /agent of w2/);
  assert.equal(reads(), 4);
  frame();
  assert.equal(reads(), 0);
  const next = record('w2', own, 2);
  next.agents[0]!.label = 'later agent';
  keep(folder, next);
  assert.match(frame(), /later agent/);
  assert.equal(reads(), 1);
  // Its page closes with it
  rmSync(join(folder, 'w2'), { recursive: true });
  frame();
  assert.equal(app.state.workflowPage, undefined);

  keep(folder, record('w9', own, 99));
  now += 3000;
  await app.command('workflows', '');
  assert.deepEqual(
    app.state.picker!.items.map((item) => item.key),
    ['w9', 'live', 'w3', 'w1', 'w0'],
  );
  app.state.workflowPage = workflowPageState('nowhere');
  frame();
  assert.equal(app.state.workflowPage, undefined);
});
