import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { createConnection, type AddressInfo } from 'node:net';
import {
  cleanup,
  cleanupServer,
  instructionCeilingFor,
  isolatedRuntimeOptions,
  isolatedUserHome,
  scratch,
  until,
} from './helpers.js';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, parse } from 'node:path';
import type { RuntimeOptions } from '../src/runtime.js';

function context(): {
  after: (hook: () => void | Promise<void>) => void;
  finish: () => Promise<void>;
} {
  const hooks: (() => void | Promise<void>)[] = [];
  return {
    after: (hook) => {
      hooks.push(hook);
    },
    finish: async () => {
      for (const hook of hooks) await hook();
    },
  };
}

test('owned SQLite cleanup closes the database before removing its scratch directory', async () => {
  const t = context();
  const root = scratch(t);
  const database = new DatabaseSync(join(root, 'knowledge.sqlite'));
  database.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(id INTEGER)');
  cleanup(t, () => {
    // macOS allows unlinking an open database; Windows does not. Pin the
    // ownership order on both rather than relying on unlink succeeding.
    assert.equal(existsSync(join(root, 'knowledge.sqlite')), true);
    assert.equal(database.isOpen, true);
    database.close();
  });
  await t.finish();
  assert.equal(database.isOpen, false);
  assert.equal(existsSync(root), false);
});

test('scratch cleanup yields to pending process callbacks and removes every owned directory', async () => {
  const t = context();
  const root = scratch(t);
  const nested = join(root, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, 'output.log'), 'finished');
  const order: string[] = [];
  cleanup(t, () => {
    order.push('first');
  });
  cleanup(t, () => {
    order.push('second');
  });
  let callbackRan = false;
  const callback = nextTurn().then(() => {
    callbackRan = true;
  });
  try {
    await t.finish();
    assert.equal(callbackRan, true);
    assert.deepEqual(order, ['second', 'first']);
    assert.equal(existsSync(root), false);
  } finally {
    await callback;
  }
});

test('a failed resource cleanup still removes scratch files and reports the original failure', async () => {
  const t = context();
  const root = scratch(t);
  writeFileSync(join(root, 'output.log'), 'finished');
  const failure = new Error('resource did not close');
  let anotherClosed = false;
  cleanup(t, () => {
    anotherClosed = true;
  });
  cleanup(t, () => {
    throw failure;
  });
  await assert.rejects(t.finish(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, 'test resource cleanup failed');
    assert.deepEqual(error.errors, [failure]);
    return true;
  });
  assert.equal(anotherClosed, true);
  assert.equal(existsSync(root), false);
});

test('a failed browser cleanup still closes its fixture server and connected socket', async () => {
  const t = context();
  const root = scratch(t);
  const server = createServer();
  cleanupServer(t, server);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const connected = once(server, 'connection');
  const client = createConnection(
    (server.address() as AddressInfo).port,
    '127.0.0.1',
  );
  client.on('error', () => {});
  const disconnected = new Promise<void>((resolve) => {
    client.once('close', resolve);
  });
  const failure = new Error('browser did not close');
  cleanup(t, () => {
    throw failure;
  });
  try {
    await connected;
    await assert.rejects(t.finish(), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [failure]);
      return true;
    });
    await disconnected;
    assert.equal(client.destroyed, true);
    assert.equal(server.listening, false);
    assert.equal(existsSync(root), false);
  } finally {
    client.destroy();
    server.closeAllConnections();
    server.close();
  }
});

test('a wait reads a label function only when it gives up, and ends when its signal aborts', async () => {
  let reads = 0;
  await assert.rejects(
    until(() => false, { timeout: 50, label: () => `state ${++reads}` }),
    { message: 'timed out after 50 ms waiting for state 1' },
  );
  assert.equal(reads, 1);
  const controller = new AbortController();
  const reason = new Error('the test was cancelled');
  const waiting = until(() => false, {
    timeout: 60_000,
    signal: controller.signal,
  });
  controller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
});

test('instructionCeilingFor stops at the top scratch folder inside tmpdir and preserves inner ancestors', () => {
  const t = context();
  const root = scratch(t, 'circle-ceiling-test-');
  const nested = join(root, 'repo', 'pkg');
  mkdirSync(nested, { recursive: true });
  assert.equal(instructionCeilingFor(root), root);
  assert.equal(instructionCeilingFor(nested), root);
  // A folder that does not exist yet still resolves under the canonical scratch root.
  assert.equal(instructionCeilingFor(join(root, 'future', 'ws')), root);
  // A path not strictly inside tmpdir falls back to itself.
  const fsRoot = parse(tmpdir()).root;
  assert.equal(instructionCeilingFor(fsRoot), fsRoot);
  assert.equal(
    instructionCeilingFor(tmpdir()),
    instructionCeilingFor(tmpdir()),
  );
  assert.notEqual(instructionCeilingFor(tmpdir()), dirname(tmpdir()));
  return t.finish();
});

test('isolatedUserHome caches one empty directory per test and isolatedRuntimeOptions preserves explicit values', async () => {
  const t = context();
  const root = scratch(t);
  const home = isolatedUserHome(t);
  assert.equal(isolatedUserHome(t), home);
  assert.deepEqual(readdirSync(home), []);
  const filled = isolatedRuntimeOptions(t, {
    workspace: join(root, 'ws'),
    home: join(root, 'home'),
  } as RuntimeOptions);
  assert.equal(filled.userHome, home);
  assert.equal(filled.instructionCeiling, root);

  const customUser = join(root, 'custom-user');
  const customCeiling = join(root, 'ws');
  const t2 = context();
  const explicit = isolatedRuntimeOptions(t2, {
    workspace: join(root, 'ws'),
    home: join(root, 'home'),
    userHome: customUser,
    instructionCeiling: customCeiling,
  } as RuntimeOptions);
  assert.equal(explicit.userHome, customUser);
  assert.equal(explicit.instructionCeiling, customCeiling);
  await t2.finish();
  await t.finish();
  assert.equal(existsSync(home), false);
});
