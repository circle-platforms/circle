import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.js';
import { CheckpointStore } from '../../../src/checkpoint_store.js';
import {
  defaultSettings,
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
