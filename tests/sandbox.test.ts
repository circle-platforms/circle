import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Sandbox } from '../src/sandbox.js';
import { scratch } from './helpers.js';

test('Windows cancellation waits for the original tree termination after shell close and escalation', () => {
  // Isolate builtin mocks and platform changes from the other test workers.
  const sandboxUrl = new URL('../src/sandbox.ts', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    import { Sandbox } from ${JSON.stringify(sandboxUrl)};
    const child = new EventEmitter();
    child.pid = 123;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    childProcess.spawn = () => child;
    const requests = [];
    childProcess.execFile = (file, args, callback) => {
      assert.equal(file, 'taskkill');
      assert.deepEqual(args, ['/PID', '123', '/T', '/F']);
      requests.push(callback);
      // A second request can return immediately once the shell PID is gone,
      // while the first request is still terminating descendants.
      if (requests.length > 1) queueMicrotask(() => callback(null));
    };
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', {value: 'win32'});
    const controller = new AbortController();
    let settled = false;
    const running = new Sandbox(process.cwd()).execute('echo ready', controller.signal)
      .then(result => { settled = true; return result; });
    controller.abort();
    child.emit('close', 1);
    // Include the force-escalation timer, which must reuse the same request.
    await delay(650);
    assert.equal(settled, false, 'command returned before descendants were terminated');
    assert.equal(requests.length, 1);
    requests[0](null);
    const result = await running;
    assert.equal(result.exit_code, 1);
    assert.match(result.output, /Stopped:/);
  `;
  assert.doesNotThrow(() =>
    execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        timeout: 10000,
        stdio: 'pipe',
      },
    ),
  );
});

test("Windows cancellation asks taskkill nothing for a shell that has ended: its PID may be another program's", () => {
  // Isolate builtin mocks and platform changes from the other test workers.
  const sandboxUrl = new URL('../src/sandbox.ts', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    import { Sandbox } from ${JSON.stringify(sandboxUrl)};
    const child = new EventEmitter();
    child.pid = 123;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    childProcess.spawn = () => child;
    const requests = [];
    childProcess.execFile = (file, args, callback) => {
      requests.push(args);
      queueMicrotask(() => callback(null));
    };
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', {value: 'win32'});
    const controller = new AbortController();
    const running = new Sandbox(process.cwd()).execute('echo ready', controller.signal);
    // The shell has ended and Node has said so; its output is still held open by what it started
    child.exitCode = 0;
    controller.abort();
    // Include the force-escalation timer.
    await delay(650);
    assert.deepEqual(requests, []);
    child.emit('close', 0);
    const result = await running;
    assert.match(result.output, /Stopped:/);
  `;
  assert.doesNotThrow(() =>
    execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        timeout: 10000,
        stdio: 'pipe',
      },
    ),
  );
});

test('a confined sandbox keeps every path a tool names inside its workspace and the folders Circle writes its own output in', (t) => {
  const root = scratch(t, 'circle-confined-');
  const workspace = join(root, 'mine');
  const other = join(root, 'theirs');
  const output = join(root, 'output');
  for (const folder of [workspace, other, output]) mkdirSync(folder);
  writeFileSync(join(other, 'secret.txt'), 'not yours');
  // A file link needs a privilege on Windows; a folder link there is a junction
  const links = ['folder/secret.txt'];
  symlinkSync(
    other,
    join(workspace, 'folder'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  if (process.platform !== 'win32') {
    symlinkSync(join(other, 'secret.txt'), join(workspace, 'link.txt'));
    links.push('link.txt');
  }

  const open = new Sandbox(workspace, output);
  assert.equal(
    open.resolvePath(join(other, 'secret.txt')).endsWith('secret.txt'),
    true,
  );

  const sandbox = new Sandbox(workspace, output);
  sandbox.confined = true;
  assert.equal(
    sandbox.resolvePath('notes.txt'),
    join(sandbox.workspace, 'notes.txt'),
  );
  assert.equal(
    sandbox.resolvePath(join(workspace, 'deep', 'notes.txt')),
    join(sandbox.workspace, 'deep', 'notes.txt'),
  );
  // Circle's own output folders are where its own tools keep what they made
  assert.doesNotThrow(() => sandbox.resolvePath('large_tool_results/a.txt'));
  for (const refused of [
    join(other, 'secret.txt'),
    other,
    '/etc/hosts',
    '~/.circle',
    // a link inside the workspace does not lead out of it
    ...links,
  ])
    assert.throws(
      () => sandbox.resolvePath(refused),
      /outside the workspace/,
      refused,
    );
  // A path with .. is refused as it always was, and what it names is not let through by being named without it
  assert.throws(
    () => sandbox.resolvePath('../theirs/secret.txt'),
    /Path traversal not allowed/,
  );
  assert.equal(sandbox.isInside('notes.txt'), true);
});

test('the files of a skill are those in its folder: no link out of it, no credential or private name, and nothing in a confined session', (t) => {
  const workspace = scratch(t);
  const home = scratch(t);
  const skill = join(home, 'skills', 'demo');
  mkdirSync(join(skill, '.git'), { recursive: true });
  for (const path of ['notes.md', '.env', join('.git', 'config')])
    writeFileSync(join(skill, path), 'x');
  const other = join(home, 'other');
  mkdirSync(other);
  writeFileSync(join(home, 'skills', 'other.md'), 'x');
  writeFileSync(join(other, 'notes.md'), 'x');
  // A junction on Windows, which needs no privilege
  symlinkSync(
    other,
    join(skill, 'out'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const sandbox = new Sandbox(workspace);
  const has = (...names: string[]) =>
    sandbox.isSkillFile(join(home, 'skills', ...names));
  assert.equal(has('demo', 'notes.md'), false, 'no skills are known');
  sandbox.skillFolders = () => [skill, join(home, 'gone')];
  assert.deepEqual(
    [
      has('demo', 'notes.md'),
      has('demo'),
      has('demo', '.env'),
      has('demo', '.git', 'config'),
      has('demo', 'out', 'notes.md'),
      has('other.md'),
      has('demo-other', 'notes.md'),
    ],
    [true, true, false, false, false, false, false],
  );
  sandbox.confined = true;
  assert.equal(has('demo', 'notes.md'), false);
});
