// A workflow's run as the window gets it: a job of the background jobs, and where the run stands, phase by phase,
// with each agent's subagent record. The real runtime and store, with a scripted model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import { ScriptedModel } from '../../../src/testing.ts';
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
  // The jobs mode lists it, and finds its run
  assert.deepEqual(
    sessionJobs(sessionId, snapshot.jobs).running.map((one) => one.id),
    [job.id],
  );
  assert.equal(jobRun(job, snapshot.workflows), record);
  assert.deepEqual(
    [record!.name, record!.status, record!.phase, record!.done, record!.total],
    ['pair', 'running', 'Work', 1, 3],
  );
  assert.deepEqual(record!.phases, [
    { title: 'Work', total: 3, running: 1, waiting: 0, done: 1, failed: 0 },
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
    assert.match(agent.elapsed ?? '', /^\d+s$/);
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
