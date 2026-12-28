import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { saveSecret } from '../src/secrets.js';
import { SessionApp } from '../src/tui/session_app.js';
import { rpcMessage } from '../src/rpc_codec.js';
import { validateMessages } from '../src/session_graph.js';
import {
  cleanup,
  scratch,
  cancellationFixture,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';
const command = (
  root: string,
  code: string,
  filename = 'command.cjs',
): string => {
  const path = join(root, filename);
  writeFileSync(path, code);
  return `"${process.execPath}" "${path}"`;
};
test('user commands execute without a model turn, share exact output with the next request and restore after export/restart', async (t) => {
  const root = scratch(t);
  const model = new ScriptedModel([
    { message: { id: 'answer', role: 'assistant', content: 'seen' } },
  ]);
  const settings = defaultSettings();
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const text = command(
    root,
    "require('node:fs').writeFileSync('receipt', 'written'); console.log('actual 中文🙂 output');",
  );
  const result = await runtime.userShells.run(text);
  assert.equal(result.exit_code, 0);
  assert.equal(model.requests.length, 0);
  assert.equal(readFileSync(join(root, 'receipt'), 'utf8'), 'written');
  const message = runtime.harness.messages[0]!;
  assert.equal(message.shell!.output, 'actual 中文🙂 output\n');
  assert.equal(message.display, '!' + text);
  assert.equal(
    (rpcMessage(message).data.additional_kwargs as any).circle_shell.output,
    message.shell!.output,
  );
  await runtime.harness.run('Use my command output');
  assert.equal(
    model.requests[0]!.messages[0]!.shell!.output,
    message.shell!.output,
  );
  validateMessages(runtime.harness.messages);
  const sessionId = runtime.session.id;
  const messages = runtime.harness.messages;
  const bundle = runtime.exportSession();
  await runtime.close();
  const reopened = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model: new ScriptedModel(),
      sessionId,
    }),
  );
  cleanup(t, () => reopened.close());
  assert.deepEqual(reopened.harness.messages, messages);
  const imported = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: join(root, 'imported'),
      settings,
      model: new ScriptedModel(),
    }),
  );
  cleanup(t, () => imported.close());
  await imported.importSession(bundle);
  assert.deepEqual(imported.harness.messages, messages);
});

test('quiet foreground and background commands make real effects without entering the next model request or saved history', async (t) => {
  const root = scratch(t);
  const model = new ScriptedModel([
    { message: { id: 'answer', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.userShells.run(
    command(root, "console.log('private foreground receipt');"),
    true,
  );
  const running = runtime.userShells.run(
    command(
      root,
      "require('node:fs').writeFileSync('started', 'yes'); setTimeout(() => { console.log('private background receipt'); require('node:fs').writeFileSync('finished', 'yes'); }, 150);",
      'background.cjs',
    ),
    true,
  );
  await until(() => existsSync(join(root, 'started')), {
    label: 'the user command to settle',
  });
  assert.equal(runtime.jobs.backgroundForeground(), 1);
  const result = await running;
  assert.ok(result.job);
  await until(() => runtime.userShells.views.at(-1)!.status === 'done', {
    label: 'the user command to settle',
  });
  assert.equal(existsSync(join(root, 'finished')), true);
  assert.equal(runtime.jobs.hasNotices(runtime.session.id), false);
  assert.equal(runtime.harness.messages.length, 0);
  await runtime.harness.run('A new request');
  assert.ok(
    !JSON.stringify(model.requests).includes('private foreground receipt'),
  );
  assert.ok(
    !JSON.stringify(model.requests).includes('private background receipt'),
  );
  assert.ok(
    runtime.userShells.views[0]!.output.includes('private foreground receipt'),
  );
});

test('a saved secret reads as its name in a user command and in what it prints, on screen, in the next model request and in history, also of a command that ended in the background; a quiet command is shown as it is', async (t) => {
  const root = scratch(t);
  const value = 'private-shell-value';
  saveSecret(root, 'API_TOKEN', value);
  const model = new ScriptedModel([
    { message: { id: 'answer', role: 'assistant', content: 'seen' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  const { userShells, harness } = runtime;
  const send = command(
    root,
    `const [, , text, wait] = process.argv;
     require('node:fs').appendFileSync('received', text + '\\n');
     setTimeout(() => console.log('sent ' + text), Number(wait));`,
  );
  const said = `I ran this command myself:\n$ ${send} %API_TOKEN%`;
  const result = await userShells.run(`${send} ${value} 0`);
  assert.equal(result.output, 'sent %API_TOKEN%\n');
  assert.equal(harness.messages[0]!.display, `!${send} %API_TOKEN% 0`);
  assert.equal(harness.messages[0]!.content, `${said} 0\nsent %API_TOKEN%\n`);
  const running = userShells.run(`${send} ${value} 400`);
  await until(
    () => readFileSync(join(root, 'received'), 'utf8').split('\n').length > 2,
    { label: 'the second command to start' },
  );
  assert.equal(runtime.jobs.backgroundForeground(), 1);
  assert.equal((await running).output.includes(value), false);
  await until(() => userShells.views.at(-1)!.status === 'done', {
    label: 'the second command to end',
  });
  assert.match(
    harness.messages[1]!.shell!.output,
    /^sent %API_TOKEN%\nFull output: /,
  );
  // The commands got the value itself
  assert.equal(
    readFileSync(join(root, 'received'), 'utf8'),
    `${value}\n${value}\n`,
  );
  // A password that is also a word the person wrote stays as it is written
  saveSecret(root, 'LAB_PASSWORD', 'admin');
  await harness.run('Sign in as admin with what I sent');
  await userShells.run(`${send} admin 0`);
  assert.equal(harness.messages.at(-1)!.shell!.output, 'sent admin\n');
  const everything = JSON.stringify([
    userShells.views,
    model.requests,
    runtime.store.get(runtime.session.id),
    runtime.store.messages(runtime.session.id),
  ]);
  assert.equal(everything.includes('sent %API_TOKEN%'), true);
  assert.equal(everything.includes(value), false);
  await userShells.run(`${send} ${value} 0`, true);
  const quiet = userShells.views.at(-1)!;
  assert.equal(quiet.command, `${send} ${value} 0`);
  assert.equal(quiet.output, `sent ${value}\n`);
  assert.equal(JSON.stringify(harness.messages).includes(value), false);
});

test('a line taken back from the conversation runs with the values it had; a snippet of a custom command and a quiet line on screen keep the names', async (t) => {
  const root = scratch(t);
  const value = 'private-shell-value';
  saveSecret(root, 'API_TOKEN', value);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model: new ScriptedModel(),
    }),
  );
  cleanup(t, () => runtime.close());
  const { userShells, harness } = runtime;
  const send = command(
    root,
    "require('node:fs').appendFileSync('received', process.argv[2] + '\\n'); console.log(process.argv[2]);",
  );
  const received = () =>
    readFileSync(join(root, 'received'), 'utf8').trim().split('\n');
  await userShells.runLine(`${send} ${value}`);
  const back = harness.messages[0]!.display!;
  assert.equal(back, `!${send} %API_TOKEN%`);
  await userShells.runLine(back.slice(1));
  assert.deepEqual(received(), [value, value]);
  assert.equal(harness.messages[1]!.content, harness.messages[0]!.content);
  await userShells.runLine(back.slice(1), true);
  const quiet = userShells.views.at(-1)!;
  assert.equal(quiet.command, `${send} %API_TOKEN%`);
  assert.equal(quiet.output, `${value}\n`);
  // A repository can bring a snippet, and it runs without a card
  await userShells.run(`${send} %API_TOKEN%`);
  assert.deepEqual(received(), [value, value, value, '%API_TOKEN%']);
  // Saved with the end of its line, which was not typed and would end the command there
  saveSecret(root, 'LAB', 'lab-7f\n');
  await userShells.runLine(`${send} lab-7f now`);
  const line = harness.messages.at(-1)!.display!.slice(1);
  assert.equal(line, `${send} %LAB% now`);
  assert.equal((await userShells.runLine(line)).exit_code, 0);
  assert.deepEqual(received().slice(-2), ['lab-7f', 'lab-7f']);
  // A quote is typed with a backslash before it, which the value has not
  saveSecret(root, 'PIN', 'pa"ss-w0rd');
  await userShells.runLine(`${send} "pa\\"ss-w0rd"`);
  const quoted = harness.messages.at(-1)!.display!.slice(1);
  assert.equal(quoted, `${send} "%PIN%"`);
  assert.equal((await userShells.runLine(quoted)).exit_code, 0);
  assert.deepEqual(received().slice(-2), ['pa"ss-w0rd', 'pa"ss-w0rd']);
});

test('no part of a saved secret is left in a user command: beside a name the generic mask knows, in a refusal, or when it was saved while the command ran', async (t) => {
  const root = scratch(t);
  saveSecret(root, 'LAB_PASSWORD', 'Winter,oak;lab');
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model: new ScriptedModel(),
    }),
  );
  cleanup(t, () => runtime.close());
  const { userShells, harness } = runtime;
  const print = command(
    root,
    `require('node:fs').writeFileSync('started', '');
     setTimeout(() => console.log('password=' + process.argv[3]), Number(process.argv[2]));`,
  );
  await userShells.run(`${print} 0 "Winter,oak;lab"`);
  assert.equal(harness.messages[0]!.shell!.output, 'password=***\n');
  rmSync(join(root, 'started'));
  const running = userShells.run(`${print} 400 "saved-meanwhile"`);
  await until(() => existsSync(join(root, 'started')), {
    label: 'the command to start',
  });
  saveSecret(root, 'LAB_PASSWORD', 'saved-meanwhile');
  assert.equal(runtime.jobs.backgroundForeground(), 1);
  await running;
  await until(() => userShells.views.at(-1)!.status === 'done', {
    label: 'the command to end',
  });
  const later = harness.messages[1]!;
  assert.equal(later.shell!.command, `${print} 400 "%LAB_PASSWORD%"`);
  assert.match(later.shell!.output, /^password=\*\*\*\nFull output: /);
  const refused = /'%LAB_PASSWORD%\.pem' is a credential file/;
  await assert.rejects(userShells.run('cat saved-meanwhile.pem'), refused);
  assert.match(userShells.views.at(-1)!.output, refused);
  // What is said beside the conversation has the name also of a quiet command, whose own row has the value
  await assert.rejects(
    userShells.runLine('cat %LAB_PASSWORD%.pem', true),
    refused,
  );
  assert.match(userShells.views.at(-1)!.output, /'saved-meanwhile\.pem'/);
  const stored = JSON.stringify(harness.messages);
  assert.equal(stored.includes('oak'), false);
  assert.equal(stored.includes('saved-meanwhile'), false);
});

test('cancellation stops a real user process tree, blocks concurrent model starts and does not share an incomplete result', async (t) => {
  const root = scratch(t);
  const fixture = await cancellationFixture(t, root);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model: new ScriptedModel(),
    }),
  );
  cleanup(t, async () => {
    const closing = runtime.close();
    await fixture.close();
    await closing;
  });
  const running = runtime.userShells.run(fixture.command);
  // Observe rejection immediately so intentional cancellation is never unhandled.
  const outcome = running.then(
    () => 'finished',
    () => 'stopped',
  );
  await fixture.ready();
  assert.equal(runtime.busy, true);
  await assert.rejects(
    runtime.harness.run('must not start'),
    /user command is running/,
  );
  await fixture.exited(runtime.cancel());
  assert.equal(await outcome, 'stopped');
  assert.equal(runtime.busy, false);
  assert.equal(await fixture.release(), 'closed');
  assert.equal(existsSync(join(root, 'late')), false);
  assert.equal(runtime.harness.messages.length, 0);
  assert.equal(runtime.userShells.views[0]!.status, 'stopped');
});

test('terminal ! and !! submissions use owned execution; queued prompts start after the command and include only shared output', async (t) => {
  const root = scratch(t);
  const settings = defaultSettings();
  const model = new ScriptedModel([
    { message: { id: 'answer', role: 'assistant', content: 'queued answer' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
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
  const running = app.submit(
    '!' + command(root, "setTimeout(() => console.log('shared result'), 100);"),
  );
  await app.submit('Queued prompt');
  assert.equal(runtime.harness.pendingMessageCount, 1);
  await running;
  await until(() => model.requests.length === 1 && !runtime.busy, {
    label: 'the user command to settle',
  });
  assert.equal(model.requests[0]!.messages.at(-1)!.content, 'Queued prompt');
  assert.ok(
    model.requests[0]!.messages.some((message) =>
      message.shell?.output.includes('shared result'),
    ),
  );
  await app.submit(
    '!!' + command(root, "console.log('only on screen');", 'quiet.cjs'),
  );
  assert.equal(model.requests.length, 1);
  assert.ok(
    !JSON.stringify(runtime.harness.messages).includes('only on screen'),
  );
  runtime.setPlanMode(true);
  await assert.rejects(runtime.userShells.run('echo blocked'), /Plan mode/);
});
