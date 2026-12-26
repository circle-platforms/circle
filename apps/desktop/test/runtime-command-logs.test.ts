import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CommandTerminalResolution } from '../../workbench/src/command-terminal-target.ts';
import type { TerminalSnapshot } from '../src/workspace/terminal.ts';
import type { CommandLogs } from '../src/workspace/log-cleanup.ts';
import { createCommandTerminalControllerFixture } from './helpers/command-terminal-controller-fixture.ts';
import { terminalsFolder } from './helpers/terminal-log.mjs';

type Fixture = Awaited<
  ReturnType<typeof createCommandTerminalControllerFixture>
>;
/** The part of the controller that removes logs. */
const cleaner = (f: Fixture) =>
  (f.controller as unknown as { commandLogs: CommandLogs }).commandLogs;
/** The record of operations, opened for one question: Windows removes no file that is open. */
function operations(f: Fixture, sql: string, ...values: (string | number)[]) {
  const db = new DatabaseSync(
    join(f.data, 'workspace-operations', 'operations.sqlite'),
  );
  try {
    return db.prepare(sql).all(...values);
  } finally {
    db.close();
  }
}
/** Conversations that were deleted when the application ended, before their logs were gone. */
const cutShort = (f: Fixture, id: string) =>
  writeFile(
    join(f.data, 'workspace-services', 'missing-conversations.json'),
    JSON.stringify({ [id]: 0 }),
  );

const unix = { skip: process.platform === 'win32' };
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Files are removed while they are looked at. */
const removed = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};
/** The files under `folder` that hold `text`, but for the database of the conversations. */
async function holding(folder: string, text: string): Promise<string[]> {
  const found: string[] = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(removed);
  for (const entry of entries ?? []) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await holding(path, text)));
    else if (!entry.name.startsWith('circle.sqlite'))
      if ((await readFile(path).catch(removed))?.includes(text))
        found.push(path);
  }
  return found;
}

test(
  "a deleted conversation takes the output of its commands with it and leaves another's",
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t);
    const owned = async () => [
      ...(await holding(f.data, 'PRINTED_BY_FIRST')),
      ...(await holding(f.home, 'PRINTED_BY_FIRST')),
    ];
    const run = async (name: string, sessionId: string) => {
      for (const quiet of [true, false]) {
        const reply = await f.call(
          'shell',
          // The command does not hold what it prints: records name the command
          { command: `printf 'PRINTED_BY_%s\\n' ${name}`, quiet },
          sessionId,
        );
        assert.equal(reply.ok, true, reply.error);
      }
    };
    await run('FIRST', f.parentId);
    const other = await f.call('new-session');
    const otherId = (other.data as { sessionId: string }).sessionId;
    assert.notEqual(otherId, f.parentId);
    await run('SECOND', otherId);
    const before = await owned();
    // The terminal's log and what the model can read back, of each command
    assert.equal(before.length, 4, before.join('\n'));
    // Archiving is no deletion
    const archived = await f.call('archive-session', {
      id: f.parentId,
      archived: true,
    });
    assert.equal(archived.ok, true, archived.error);
    assert.deepEqual(await owned(), before);
    await f.call('archive-session', { id: f.parentId, archived: false });

    const deleted = await f.call(
      'delete-session',
      { id: f.parentId, confirmed: true },
      otherId,
    );
    assert.equal(deleted.ok, true, deleted.error);
    await f.until(async () => !(await owned()).length, 'the logs to go');
    const operationsOf = (id: string) =>
      operations(f, 'SELECT id FROM operations WHERE session_id=?', id).length;
    await f.until(
      () => !operationsOf(f.parentId),
      'the record of its operations to go',
    );
    assert.equal((await holding(f.data, 'PRINTED_BY_SECOND')).length, 2);
    assert.equal((await holding(f.home, 'PRINTED_BY_SECOND')).length, 2);
    assert.equal(operationsOf(otherId), 2);
    const left = await f.service<TerminalSnapshot[]>(
      'terminal',
      'list',
      {},
      otherId,
    );
    assert.equal(left.length, 2);
  },
);

test(
  'a deletion that the application did not finish is made up for at its next start, and an old tab of another conversation stays',
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t);
    const tabOf = async (sessionId: string) => {
      const { id } = await f.service<TerminalSnapshot>(
        'terminal',
        'create',
        { shell: '/bin/sh' },
        sessionId,
      );
      await f.service('terminal', 'close', { id }, sessionId);
      return id;
    };
    await f.call('shell', { command: "printf 'PRINTED_%s\\n' HERE" });
    await tabOf(f.parentId);
    const other = await f.call('new-session');
    const otherId = (other.data as { sessionId: string }).sessionId;
    const kept = await tabOf(otherId);
    // It ends right after the conversation is out of the store
    cleaner(f).forget = () => cutShort(f, f.parentId);
    const deleted = await f.call(
      'delete-session',
      { id: f.parentId, confirmed: true },
      otherId,
    );
    assert.equal(deleted.ok, true, deleted.error);
    await f.controller.close();
    const terminals = terminalsFolder(f.data, f.workspace);
    assert.equal((await readdir(terminals)).length, 3);
    const record = join(terminals, kept, 'metadata.json');
    const past = new Date(Date.now() - WEEK - 60_000).toISOString();
    await writeFile(
      record,
      JSON.stringify({
        ...JSON.parse(await readFile(record, 'utf8')),
        exitedAt: past,
      }),
    );

    const controller = await f.restart();
    await controller.initialize();
    await f.until(
      async () => (await readdir(terminals)).length === 1,
      'what the deletion left to go',
    );
    assert.deepEqual(await readdir(terminals), [kept]);
    assert.deepEqual(await holding(f.data, 'PRINTED_HERE'), []);
    const sessions = () =>
      operations(f, 'SELECT DISTINCT session_id AS id FROM operations');
    await f.until(
      () => sessions().every(({ id }) => id === otherId),
      'the operations of the deleted conversation to go',
    );
    assert.equal(sessions().length, 1);
  },
);

test(
  'a deleted conversation leaves nothing of a tab the person had closed, in a folder nobody has opened since the start',
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t);
    const { id } = await f.service<TerminalSnapshot>('terminal', 'create', {
      shell: '/bin/sh',
      label: 'its own name',
    });
    await f.service('terminal', 'close', { id });
    await f.service('terminal', 'hide', { id });
    const other = await f.call('new-session');
    const otherId = (other.data as { sessionId: string }).sessionId;
    await f.restart();
    const deleted = await f.call(
      'delete-session',
      { id: f.parentId, confirmed: true },
      otherId,
    );
    assert.equal(deleted.ok, true, deleted.error);
    // After the work that the deletion started
    await cleaner(f).forget([]);
    assert.deepEqual(await readdir(terminalsFolder(f.data, f.workspace)), []);
  },
);

test(
  'a tab of a conversation that is open without a row in the store is kept',
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t);
    const { id } = await f.service<TerminalSnapshot>('terminal', 'create', {
      shell: '/bin/sh',
    });
    await f.service('terminal', 'close', { id });
    const { store } = f.controller as unknown as {
      store: { get: (id: string) => unknown };
    };
    const get = t.mock.method(store, 'get', () => undefined);
    await cutShort(f, f.parentId);
    await cleaner(f).sweep();
    get.mock.restore();
    assert.deepEqual(await readdir(terminalsFolder(f.data, f.workspace)), [id]);
  },
);

test(
  'the journal its windows follow outlives a runtime that ended, and quitting ends the clean-up',
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t, {
      appRun: 'this-run',
    });
    await f.call('shell', { command: 'echo printed' });
    await f.controller.close();
    const journal = join(
      terminalsFolder(f.data, f.workspace),
      '..',
      'events.jsonl',
    );
    const saved = await readFile(journal, 'utf8');
    assert.match(saved, /"epoch":"this-run:/);
    const controller = await f.restart();
    // Nobody has opened the folder yet
    await cleaner(f).sweep();
    assert.equal(await readFile(journal, 'utf8'), saved);
    const closing = t.mock.method(cleaner(f), 'close');
    await controller.close();
    assert.equal(closing.mock.callCount(), 1);
  },
);

test('a record of operations that another program holds keeps nobody from quitting, and is used once it is free', async (t) => {
  const f = await createCommandTerminalControllerFixture(t, { native: false });
  const ran = await f.call('shell', { command: 'echo ran' });
  assert.equal(ran.ok, true, ran.error);
  await f.controller.close();
  // As after a crash, when its process id has gone to another program
  const own = () =>
    operations(
      f,
      'INSERT INTO owner(id,pid,token) VALUES(1,?,?)',
      process.ppid,
      'another',
    );
  own();
  const told = t.mock.method(console, 'error', () => {});
  await (await f.restart()).initialize();
  await f.until(() => told.mock.callCount() === 1, 'the sweep to be told');
  assert.match(String(told.mock.calls[0]!.arguments[1]), /live owner/);
  const refused = await f.call('shell', { command: 'echo refused' });
  assert.match(refused.error ?? '', /live owner/);
  operations(f, 'DELETE FROM owner');
  const again = await f.call('shell', { command: 'echo again' });
  assert.equal(again.ok, true, again.error);
  await f.controller.close();
  own();
  await (await f.restart()).initialize();
  await f.until(() => told.mock.callCount() === 2, 'the sweep to be told');
  await f.controller.close();
});

test(
  "what a task's model and command write stays out of the journal its windows follow",
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t, {
      childAssistantContent: 'WRITTEN_BY_THE_MODEL',
    });
    const child = await f.startChild(await f.enqueueChild());
    const resolved = await f.service<CommandTerminalResolution>(
      'terminal',
      'resolveCommand',
      { sourceSessionId: child.sessionId, toolCallId: f.toolCallId },
      child.sessionId,
    );
    assert.ok(resolved.available);
    await f.service(
      'terminal',
      'command',
      { target: resolved.target, action: 'close' },
      child.sessionId,
    );
    const printed = `READY ${child.pid}`;
    await f.until(
      () =>
        f.model.requests.some(({ messages }) =>
          messages.some(
            ({ role, content }) => role === 'tool' && content.includes(printed),
          ),
        ),
      'the task to read what its command printed',
    );
    // What was still on its way there is written by then
    await f.controller.close();
    const kinds = f.events.map(
      ({ data }) => (data.event as { kind?: string } | undefined)?.kind,
    );
    assert.ok(kinds.includes('tool_result'));
    // Each would be a write to the disk, and tells a window nothing
    assert.equal(kinds.includes('llm_token'), false);
    const workspaces = join(f.data, 'workspace-services', 'workspaces');
    let journals = JSON.stringify(f.events);
    for (const folder of await readdir(workspaces))
      journals += await readFile(
        join(workspaces, folder, 'events.jsonl'),
        'utf8',
      );
    assert.equal(journals.includes(printed), false);
    assert.equal(journals.includes('WRITTEN_BY_THE_MODEL'), false);
  },
);

test(
  'at the start the logs of commands that ended a week ago go, and their terminals are said to be cleaned up',
  unix,
  async (t) => {
    const f = await createCommandTerminalControllerFixture(t);
    const ran = async (age: string) => {
      const reply = await f.call('shell', {
        command: `printf '%s_OUTPUT\\n' ${age}`,
      });
      assert.equal(reply.ok, true, reply.error);
      const { userShellId } = (
        reply.data as { execution: { userShellId: string } }
      ).execution;
      return () =>
        f.service<CommandTerminalResolution>('terminal', 'resolveCommand', {
          sourceSessionId: f.parentId,
          userShellId,
        });
    };
    const resolveOld = await ran('OLD');
    const resolveRecent = await ran('RECENT');
    assert.equal((await resolveOld()).available, true);
    await f.controller.close();

    // What was written before a week ago, as an application left alone for that long has it
    const terminals = terminalsFolder(f.data, f.workspace);
    const past = new Date(Date.now() - WEEK - 60_000);
    const [log] = await holding(terminals, 'OLD_OUTPUT');
    assert.ok(log);
    const record = join(log, '..', 'metadata.json');
    const saved = JSON.parse(await readFile(record, 'utf8'));
    await writeFile(
      record,
      JSON.stringify({ ...saved, exitedAt: past.toISOString() }),
    );
    await utimes(log, past, past);
    // The output of an earlier run, in a project that is not opened again
    const abandoned = join(
      f.home,
      'projects',
      'elsewhere-000000000000',
      'background_jobs',
      '2147483646-1000-aaaaaaaa',
    );
    await mkdir(abandoned, { recursive: true });
    await writeFile(join(abandoned, 'run-1.log'), 'ABANDONED');

    const controller = await f.restart();
    await controller.initialize();
    await f.until(
      async () => !(await holding(terminals, 'OLD_OUTPUT')).length,
      'the old log to go',
    );
    await f.until(() => !existsSync(abandoned), 'the abandoned output to go');
    assert.equal((await holding(terminals, 'RECENT_OUTPUT')).length, 1);
    assert.equal((await resolveRecent()).available, true);
    // The command ended just now by the conversation, so its log is only missing
    assert.deepEqual(await resolveOld(), { available: false, reason: 'stale' });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + WEEK + 60_000 });
    assert.deepEqual(await resolveOld(), {
      available: false,
      reason: 'cleaned',
    });
    assert.equal((await resolveRecent()).available, true);
  },
);
