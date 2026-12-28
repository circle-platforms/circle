import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import {
  plainPreview,
  sessionRowLabel,
  shortSessionId,
} from '../src/tui/session_label.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

test('a shared title drops markdown and stays distinct', () => {
  assert.equal(plainPreview('**递归** 的例子'), '递归 的例子');
  const store = {
    messages(id: string) {
      return [
        {
          role: 'assistant',
          content: id === 'a' ? '**月亮** 很圆' : '**桂花** 糕',
        },
      ];
    },
  };
  const sessions = [
    { id: 'a', title: '中秋节 800 字文章' },
    { id: 'b', title: '中秋节 800 字文章' },
  ];
  assert.equal(
    sessionRowLabel(sessions[0]!, sessions, store),
    '中秋节 800 字文章 · 月亮 很圆',
  );
  assert.notEqual(
    sessionRowLabel(sessions[0]!, sessions, store),
    sessionRowLabel(sessions[1]!, sessions, store),
  );
});

test('/resume tells sessions of one title apart by one look at each first reply, and names them anew after a rename', async (t) => {
  const root = scratch(t);
  const settings = defaultSettings();
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model: new ScriptedModel([]),
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const app = new SessionApp(root, root, settings);
  app.runtime = runtime;
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => {
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  const { store } = runtime;
  const saved = (title: string, reply: string): string => {
    const { id } = store.create(root, 'm', title);
    store.append(id, [
      { id: crypto.randomUUID(), role: 'user', content: 'run the tests' },
      { id: crypto.randomUUID(), role: 'assistant', content: reply },
    ]);
    return id;
  };
  const own = Array.from({ length: 30 }, (_, i) =>
    saved('fix the tests', `reply **${i}**`),
  );
  const alike = [
    saved('fix the tests', 'all green'),
    saved('fix the tests', 'all green'),
  ];
  const alone = saved('another title', 'all green');
  ui.repaint(); // the welcome block has its own rows
  let reads = 0;
  const messages = store.messages.bind(store);
  store.messages = (...args) => {
    reads++;
    return messages(...args);
  };
  await ui.command('resume', '');
  const sessions = store.list(root);
  assert.ok(
    reads <= sessions.length * 3,
    `${reads} reads for ${sessions.length} sessions`,
  );
  const label = (id: string) =>
    app.state.picker!.items.find((item) => item.key === id)!.label;
  own.forEach((id, i) => assert.equal(label(id), `fix the tests · reply ${i}`));
  for (const id of alike)
    assert.equal(label(id), `fix the tests · ${shortSessionId(id)}`);
  assert.equal(label(alone), 'another title');
  for (const session of sessions)
    assert.equal(
      label(session.id),
      sessionRowLabel(session, sessions, store),
      'one row by itself reads the same',
    );
  store.rename(alike[0]!, 'renamed', true);
  await ui.command('resume', '');
  assert.equal(label(alike[0]!), 'renamed');
  assert.equal(label(alike[1]!), 'fix the tests · all green');
});
