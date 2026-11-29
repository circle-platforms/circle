import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.js';
import { CheckpointStore } from '../../../src/checkpoint_store.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.js';
import { cleanup, scratch, until } from '../../../tests/helpers.js';

test('12-6 Desktop RuntimeController auto-continues interrupted turns on initialize and select-session', async (t: TestContext) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  saveSettings(trustFolder(defaultSettings(), workspace), home);

  const store = new CheckpointStore(home);
  const initialCrashed = store.create(workspace, 'scripted', 'startup crashed');
  store.append(initialCrashed.id, [
    { id: 'u1', role: 'user', content: 'first desktop prompt' },
  ]);
  store.noteTurn(initialCrashed.id);

  const switchCrashed = store.create(workspace, 'scripted', 'second crashed');
  store.append(switchCrashed.id, [
    { id: 'u2', role: 'user', content: 'second desktop prompt' },
  ]);
  store.noteTurn(switchCrashed.id);
  store.close();

  writeFileSync(
    join(home, 'desktop-session.json'),
    JSON.stringify({ workspace, sessionId: initialCrashed.id }) + '\n',
  );

  const model = new ScriptedModel([
    async (request: ModelRequest): Promise<ModelResponse> => ({
      message: {
        id: 'reply-1',
        role: 'assistant',
        content:
          'desktop resumed: ' +
          request.messages.find((m) => !m.internal)?.content,
      },
      usage: emptyUsage(),
    }),
    async (request: ModelRequest): Promise<ModelResponse> => ({
      message: {
        id: 'reply-2',
        role: 'assistant',
        content:
          'desktop selected: ' +
          request.messages.find((m) => !m.internal)?.content,
      },
      usage: emptyUsage(),
    }),
  ]);

  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    model,
    emit: () => {},
  });
  cleanup(t, () => controller.close());

  assert.equal(controller.snapshot().activeSessionId, initialCrashed.id);
  assert.equal(model.requests.length, 0, 'constructor waits for initialize');

  await controller.initialize();
  await until(
    () =>
      controller
        .snapshot()
        .sessions.find((s) => s.id === initialCrashed.id)
        ?.messages.some(
          (m) => m.text === 'desktop resumed: first desktop prompt',
        ) === true,
    { label: 'Desktop initialize auto-continue' },
  );

  const switched = await controller.dispatch({
    id: randomUUID(),
    name: 'select-session',
    payload: { id: switchCrashed.id },
  });
  assert.equal(switched.ok, true, switched.error);
  await until(
    () =>
      controller
        .snapshot()
        .sessions.find((s) => s.id === switchCrashed.id)
        ?.messages.some(
          (m) => m.text === 'desktop selected: second desktop prompt',
        ) === true,
    { label: 'Desktop select-session auto-continue' },
  );
  assert.equal(model.requests.length, 2);
});

/** A session of a folder, as a crash left it: its last message is the person's, and no reply was saved. */
function crashed(
  store: CheckpointStore,
  workspace: string,
  text: string,
  interrupted = true,
) {
  const session = store.create(workspace, 'scripted', text);
  store.append(session.id, [{ id: randomUUID(), role: 'user', content: text }]);
  if (interrupted) store.noteTurn(session.id);
  return session;
}

test('a folder the person has not trusted starts no turn of its own: an interrupted turn waits on initialize and on select-session', async (t: TestContext) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  // The folder is not among the trusted ones
  saveSettings(defaultSettings(), home);
  const store = new CheckpointStore(home);
  const first = crashed(store, workspace, 'first prompt');
  const second = crashed(store, workspace, 'second prompt');
  store.close();
  writeFileSync(
    join(home, 'desktop-session.json'),
    JSON.stringify({ workspace, sessionId: first.id }) + '\n',
  );
  const model = new ScriptedModel([]);
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    model,
    emit: () => {},
  });
  cleanup(t, () => controller.close());
  const kept = (controller as unknown as { store: CheckpointStore }).store;

  await controller.initialize();
  // A turn that Circle started would have claimed the interrupted one at once, whatever it went on to do
  assert.equal(kept.canContinueInterrupted(first.id), true);
  const switched = await controller.dispatch({
    id: randomUUID(),
    name: 'select-session',
    payload: { id: second.id },
  });
  assert.equal(switched.ok, true, switched.error);
  assert.equal(kept.canContinueInterrupted(second.id), true);
  assert.equal(model.requests.length, 0);
});

test('a folder the person has not trusted resumes no paused turn when he changes the model', async (t: TestContext) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  // A connection is saved, so that nothing but the folder keeps the turn from going on; the folder is not trusted
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = 'http://127.0.0.1:9/v1';
  settings.auth.model = 'model-a';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'a-key-the-quota-stopped' }, home);
  const store = new CheckpointStore(home);
  const paused = crashed(
    store,
    workspace,
    'a prompt the quota stopped',
    false,
  );
  store.setPausedTurn({
    sessionId: paused.id,
    head: store.get(paused.id)?.head ?? null,
    reason: 'quota',
    message: 'insufficient_quota',
    model: 'model-a',
    pausedAt: Date.now(),
  });
  store.close();
  writeFileSync(
    join(home, 'desktop-session.json'),
    JSON.stringify({ workspace, sessionId: paused.id }) + '\n',
  );
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    emit: () => {},
  });
  cleanup(t, () => controller.close());
  const kept = (controller as unknown as { store: CheckpointStore }).store;
  await controller.initialize();
  assert.ok(kept.pausedTurn(paused.id));

  const changed = await controller.dispatch({
    id: randomUUID(),
    name: 'set-model',
    sessionId: paused.id,
    payload: { modelId: 'model-b' },
  });
  assert.equal(changed.ok, true, changed.error);
  // Resuming clears the record at once; it is still there
  assert.ok(kept.pausedTurn(paused.id));
});
