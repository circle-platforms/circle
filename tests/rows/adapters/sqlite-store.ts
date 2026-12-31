// Adapter for stateful CheckpointStore and SQLite lock rows.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ApprovalPolicy, ApprovalStore } from '../../../src/approvals.js';
import {
  CheckpointStore,
  databaseOpenError,
} from '../../../src/checkpoint_store.js';
import { Harness } from '../../../src/harness.js';
import { DATABASE_BUSY_MESSAGE } from '../../../src/locale.js';
import type { ChatModel, Message, ModelResponse } from '../../../src/types.js';
import { emptyUsage } from '../../../src/types.js';

function withScratch<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function withScratchAsync<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

const LONG_TASK =
  'please help me fix the login bug in the authentication service that returns 500 when the session cookie is missing';

const user = (id: string, content: string): Message => ({
  id,
  role: 'user',
  content,
});

const reply = (id: string, content: string): Message => ({
  id,
  role: 'assistant',
  content,
});

async function runCase(
  input: { case: string },
  repo: string,
): Promise<unknown> {
  switch (input.case) {
    case 'stale_lock_after_sleep':
      return withScratch('circle-row-lock-', (home) => {
        const store = new CheckpointStore(home);
        const session = store.create(home, 'model');
        store.claimSession(session.id);
        const realNow = Date.now;
        try {
          Date.now = () => realNow() + 60_000;
          new CheckpointStore(home).close();
          Date.now = realNow;
          const lockFiles = readdirSync(join(home, 'session-locks')).filter(
            (name) => name.endsWith('.lock'),
          );
          return { hasLockAfterSweep: lockFiles.length > 0 };
        } finally {
          Date.now = realNow;
          store.releaseSession(session.id);
          store.close();
        }
      });

    case 'incremental_checkpoint_cache':
      return withScratch('circle-row-cache-', (home) => {
        const store = new CheckpointStore(home);
        const other = new CheckpointStore(home);
        try {
          const session = store.create('/w', 'm');
          const picture: Message = {
            id: 'u1',
            role: 'user',
            content: 'and this screenshot',
            attachments: [
              {
                kind: 'image',
                mime_type: 'image/png',
                filename: 'screen.png',
                data: 'A'.repeat(4_000_000),
                sha256: '0'.repeat(64),
              },
            ],
          };
          store.append(session.id, [picture, reply('a1', 'a big one')]);
          const first = store.tree(session.id);
          const sameTreeArray = store.tree(session.id) === first;
          const sameFirstMessage =
            store.messages(session.id)[0] === first[0]!.message;
          store.append(session.id, [
            user('u2', 'two'),
            reply('a2', 'second answer'),
          ]);
          const second = store.tree(session.id);
          const reusedAfterOwnAppend = second
            .slice(0, 2)
            .every((row, i) => row === first[i]);
          other.append(session.id, [user('u3', 'from the terminal')]);
          const third = store.tree(session.id);
          const reusedAfterOtherAppend = third
            .slice(0, 4)
            .every((row, i) => row === second[i]);
          const idsAfterOtherAppend = third.map((row) => row.message.id);
          store.select(session.id, first[1]!.id);
          store.append(session.id, [user('u4', 'a branch')]);
          const branchIds = store.messages(session.id).map((m) => m.id);
          const treeLengthWithBranch = store.tree(session.id).length;
          other.delete(session.id);
          const treeLengthAfterDelete = store.tree(session.id).length;
          return {
            sameTreeArray,
            sameFirstMessage,
            reusedAfterOwnAppend,
            reusedAfterOtherAppend,
            idsAfterOtherAppend,
            branchIds,
            treeLengthWithBranch,
            treeLengthAfterDelete,
          };
        } finally {
          store.close();
          other.close();
        }
      });

    case 'agent_summary_guard':
      return withScratchAsync('circle-row-summary-', async (home) => {
        const model: ChatModel = {
          model: 'scripted',
          async complete(): Promise<ModelResponse> {
            return {
              message: { id: 't', role: 'assistant', content: '' },
              usage: emptyUsage(),
            };
          },
        };
        const store = new CheckpointStore(home);
        let reloaded: CheckpointStore | undefined;
        try {
          const parent = store.create(home, model.model);
          const original = 'general-purpose: ' + LONG_TASK;
          const child = store.create(
            home,
            model.model,
            original,
            undefined,
            parent.id,
          );
          const policy = new ApprovalPolicy(
            new ApprovalStore(join(home, 'approvals')),
            home,
          );
          const harness = new Harness({
            model,
            tools: [],
            store,
            session: parent,
            policy,
            system: 'test',
          });
          harness.nameAgent(child, LONG_TASK, model);
          await harness.finishTitle();
          const afterEmptyTitle = store.get(child.id)!.title;
          const afterEmptySummary = store.get(child.id)!.agent_summary;
          const parentAccepted = store.saveAgentSummary(
            parent.id,
            parent.title,
            'Not a child',
          );
          const firstAccepted = store.saveAgentSummary(
            child.id,
            original,
            'Export inspection',
          );
          const lateAccepted = store.saveAgentSummary(
            child.id,
            original,
            'Late reply',
          );
          const other = store.create(
            home,
            model.model,
            original,
            undefined,
            parent.id,
          );
          store.rename(other.id, 'Manual title', true);
          const renamedAccepted = store.saveAgentSummary(
            other.id,
            original,
            'Late reply',
          );
          store.close();
          reloaded = new CheckpointStore(home);
          return {
            titleKeptAfterEmpty: afterEmptyTitle === original,
            summaryNullAfterEmpty: afterEmptySummary === null,
            parentAccepted,
            firstAccepted,
            lateAccepted,
            renamedAccepted,
            reloadedSummary: reloaded.get(child.id)?.agent_summary,
            reloadedChildTitleSame: reloaded.get(child.id)?.title === original,
            reloadedOtherTitle: reloaded.get(other.id)?.title,
          };
        } finally {
          try {
            store.close();
          } catch {
            /* Already closed before reload. */
          }
          reloaded?.close();
        }
      });

    case 'database_open_error':
      return withScratch('circle-row-db-err-', (home) => {
        const locked = Object.assign(new Error('database is locked'), {
          errcode: 5,
        });
        const friendly = databaseOpenError(locked) as Error & { code?: string };
        const busy = databaseOpenError(new Error('SQLITE_BUSY'));
        const other = new Error('unable to open database file');
        const otherSameRef = databaseOpenError(other) === other;
        const saved = {
          LANG: process.env.LANG,
          LC_ALL: process.env.LC_ALL,
          LANGUAGE: process.env.LANGUAGE,
          CIRCLE_DESKTOP_RUNTIME_HOME: process.env.CIRCLE_DESKTOP_RUNTIME_HOME,
        };
        try {
          process.env.LANG = 'zh_CN.UTF-8';
          process.env.LC_ALL = 'zh_CN.UTF-8';
          delete process.env.LANGUAGE;
          delete process.env.CIRCLE_DESKTOP_RUNTIME_HOME;
          const terminalOnZh = databaseOpenError(locked).message;
          process.env.CIRCLE_DESKTOP_RUNTIME_HOME = home;
          const desktopOnZh = databaseOpenError(locked).message;
          process.env.LANG = 'en_US.UTF-8';
          process.env.LC_ALL = 'en_US.UTF-8';
          const desktopOnEn = databaseOpenError(locked).message;
          return {
            code: friendly.code,
            message: friendly.message,
            causeSameRef: friendly.cause === locked,
            busyMessage: busy.message,
            otherSameRef,
            terminalStaysEnglish: terminalOnZh === DATABASE_BUSY_MESSAGE,
            desktopZhHasChinese: desktopOnZh.includes('另一个 Circle'),
            desktopZhNoEnglishBusy: !desktopOnZh.includes('database is busy'),
            desktopEnMatches: desktopOnEn === DATABASE_BUSY_MESSAGE,
          };
        } finally {
          for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
      });

    case 'locked_database_waits':
      return withScratchAsync('circle-row-db-wait-', async (home) => {
        const prepared = new CheckpointStore(home);
        prepared.close();
        const db = new DatabaseSync(join(home, 'circle.sqlite'), {
          timeout: 5000,
        });
        db.exec('BEGIN EXCLUSIVE');
        const moduleUrl = JSON.stringify(
          pathToFileURL(join(repo, 'src/checkpoint_store.ts')).href,
        );
        const worker = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '--eval',
            `
              import { writeSync } from 'node:fs';
              import { CheckpointStore } from ${moduleUrl};
              writeSync(1, 'starting\\n');
              const store = new CheckpointStore(process.env.TEST_HOME, {
                onBusy() { writeSync(1, 'waiting\\n'); },
              });
              writeSync(1, 'opened\\n');
              store.close();
            `,
          ],
          {
            cwd: repo,
            env: { ...process.env, TEST_HOME: home },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let out = '';
        worker.stdout!.setEncoding('utf8');
        worker.stdout!.on('data', (chunk) => {
          out += chunk;
        });
        const exited = once(worker, 'exit');
        const waitFor = async (predicate: () => boolean, timeout = 8000) => {
          const deadline = Date.now() + timeout;
          while (!predicate()) {
            if (Date.now() > deadline) throw new Error(`timed out: ${out}`);
            await new Promise((r) => setTimeout(r, 20));
          }
        };
        try {
          await waitFor(() => out.includes('starting'));
          await waitFor(() => out.includes('waiting'));
          const openedWhileLocked = out.includes('opened');
          db.exec('COMMIT');
          await waitFor(() => out.includes('opened'));
          const [code] = await exited;
          return {
            sawWaiting: out.includes('waiting'),
            openedWhileLocked,
            openedAfterCommit: out.includes('opened'),
            exitCode: code,
          };
        } finally {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* Already committed or closed. */
          }
          try {
            db.close();
          } catch {
            /* Already closed. */
          }
          if (worker.exitCode === null && worker.signalCode === null) {
            worker.kill('SIGKILL');
            await once(worker, 'exit');
          }
        }
      });

    case 'repair_interrupted':
      return withScratch('circle-row-repair-', (home) => {
        const store = new CheckpointStore(home);
        try {
          const lone = store.create(home, 'model');
          store.append(lone.id, [{ id: 'u', role: 'user', content: 'hello' }]);
          const loneUpdated = store.get(lone.id)!.updated;
          store.repairInterrupted(lone.id);
          const withoutOpenTurn = store
            .messages(lone.id)
            .filter((m) => m.internal === 'interrupted').length;
          store.noteTurn(lone.id);
          store.repairInterrupted(lone.id);
          store.repairInterrupted(lone.id);
          const loneMarks = store
            .messages(lone.id)
            .filter((m) => m.internal === 'interrupted');
          const loneUpdatedUnchanged =
            store.get(lone.id)!.updated === loneUpdated;

          const streamed = store.create(home, 'model');
          store.append(streamed.id, [
            { id: 'u2', role: 'user', content: 'go on' },
            {
              id: 'a2',
              role: 'assistant',
              content: 'partial',
              thinking: 'still going',
              interrupted: true,
              usage: {
                input_tokens: 10,
                output_tokens: 4,
                cache_read_tokens: 0,
              },
            },
          ]);
          store.noteTurn(streamed.id);
          store.repairInterrupted(streamed.id);
          store.repairInterrupted(streamed.id);
          const partialMarks = store
            .messages(streamed.id)
            .filter((m) => m.internal === 'interrupted').length;

          const reading = store.create(home, 'model');
          store.append(reading.id, [
            { id: 'u4', role: 'user', content: 'look' },
            {
              id: 'a4',
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'call-4', name: 'read_file', args: {} }],
            },
            {
              id: 't4',
              role: 'tool',
              tool_call_id: 'call-4',
              name: 'read_file',
              content: 'contents',
            },
          ]);
          store.repairInterrupted(reading.id);
          const toolWithoutOpenTurn = store
            .messages(reading.id)
            .filter((m) => m.internal === 'interrupted').length;
          store.noteTurn(reading.id);
          store.repairInterrupted(reading.id);
          store.repairInterrupted(reading.id);
          const toolMarks = store
            .messages(reading.id)
            .filter((m) => m.internal === 'interrupted').length;
          const toolLastInternal = store.messages(reading.id).at(-1)?.internal;

          const finished = store.create(home, 'model');
          store.append(finished.id, [
            { id: 'u3', role: 'user', content: 'done' },
            {
              id: 'a3',
              role: 'assistant',
              content: 'all of it',
              request_model: 'model',
            },
          ]);
          store.repairInterrupted(finished.id);
          const finishedMarks = store
            .messages(finished.id)
            .filter((m) => m.internal === 'interrupted').length;

          return {
            withoutOpenTurn,
            loneMarkCount: loneMarks.length,
            loneDisplay: loneMarks[0]?.display,
            loneUpdatedUnchanged,
            partialMarks,
            toolWithoutOpenTurn,
            toolMarks,
            toolLastInternal,
            finishedMarks,
          };
        } finally {
          store.close();
        }
      });

    case 'rename_and_repair_preserve_order':
      return withScratch('circle-row-order-', (home) => {
        const store = new CheckpointStore(home);
        const realNow = Date.now;
        let tick = realNow();
        Date.now = () => tick;
        try {
          const older = store.create(home, 'model', 'older');
          store.append(older.id, [
            {
              id: 'u',
              role: 'user',
              content: 'first question from earlier today',
            },
            { id: 'a', role: 'assistant', content: 'done' },
          ]);
          const olderUpdated = store.get(older.id)!.updated;
          tick += 10;
          const newer = store.create(home, 'model', 'newer');
          store.append(newer.id, [
            {
              id: 'u2',
              role: 'user',
              content: 'second question from later today',
            },
            { id: 'a2', role: 'assistant', content: 'done' },
          ]);
          tick += 10;
          store.rename(older.id, 'renamed');
          const afterRenameTitle = store.get(older.id)!.title;
          const afterRenameUpdatedSame =
            store.get(older.id)!.updated === olderUpdated;
          store.append(older.id, [
            {
              id: 'mark',
              role: 'user',
              content: 'opened',
              display: 'Interrupted',
              internal: 'interrupted',
            },
          ]);
          store.rename(older.id, 'repaired title');
          const listIds = store.list().map((s) => s.id);
          return {
            afterRenameTitle,
            afterRenameUpdatedSame,
            updatedSameAfterRepair:
              store.get(older.id)!.updated === olderUpdated,
            orderUnchanged:
              listIds.length === 2 &&
              listIds[0] === newer.id &&
              listIds[1] === older.id,
          };
        } finally {
          Date.now = realNow;
          store.close();
        }
      });

    case 'empty_and_unanswered_sessions':
      return withScratch('circle-row-empty-', (home) => {
        const workspace = mkdtempSync(join(tmpdir(), 'circle-row-ws-'));
        const store = new CheckpointStore(home);
        let legacy: CheckpointStore | undefined;
        let held: CheckpointStore | undefined;
        let purged: CheckpointStore | undefined;
        try {
          const parked = store.create(
            workspace,
            'model',
            '',
            undefined,
            null,
            true,
          );
          const listInitially = store.list().length;
          const headInitially = store.get(parked.id)?.head ?? null;
          store.append(parked.id, []);
          const listAfterEmptyAppend = store.list().length;
          store.append(parked.id, [{ id: 'u1', role: 'user', content: 'hi' }]);
          const listAfterUserAppend = store.list().length;
          const abandonedParked = store.abandonUnanswered(parked.id);
          const listAfterAbandon = store.list().length;
          const titleAfterAbandon = store.get(parked.id)?.title;
          const kept = store.create(workspace, 'model');
          store.append(kept.id, [
            { id: 'u2', role: 'user', content: 'stay' },
            { id: 'a2', role: 'assistant', content: 'ok' },
          ]);
          const abandonedKept = store.abandonUnanswered(kept.id);
          store.close();

          legacy = new CheckpointStore(home);
          legacy.create(workspace, 'model', '', 'circle-empty');
          const legacyVisibleDefault = legacy
            .list()
            .some((s) => s.id === 'circle-empty');
          const legacyVisibleWithEmpty = legacy
            .list(workspace, false, true)
            .some((s) => s.id === 'circle-empty');
          legacy.close();

          held = new CheckpointStore(home);
          const live = held.create(workspace, 'model', '', 'circle-live');
          held.claimSession(live.id);
          purged = new CheckpointStore(home);
          purged.purgeEmptySessions();
          const emptyRemoved = purged.get('circle-empty') === undefined;
          const liveKeptWhileHeld = purged.get('circle-live') !== undefined;
          const listWhileHeld = purged.list().length;
          held.releaseSession(live.id);
          purged.purgeEmptySessions();
          const liveRemovedAfterRelease =
            purged.get('circle-live') === undefined;
          return {
            listInitially,
            headInitially,
            listAfterEmptyAppend,
            listAfterUserAppend,
            abandonedParked,
            listAfterAbandon,
            titleAfterAbandon,
            abandonedKept,
            legacyVisibleDefault,
            legacyVisibleWithEmpty,
            emptyRemoved,
            liveKeptWhileHeld,
            listWhileHeld,
            liveRemovedAfterRelease,
          };
        } finally {
          try {
            store.close();
          } catch {
            /* Already closed. */
          }
          try {
            legacy?.close();
          } catch {
            /* Already closed. */
          }
          try {
            held?.close();
          } catch {
            /* Already closed. */
          }
          try {
            purged?.close();
          } catch {
            /* Already closed. */
          }
          rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
        }
      });

    default:
      throw new Error(`unknown sqlite-store case: ${input.case}`);
  }
}

export async function run(
  input: unknown,
  row: { repo: string },
): Promise<unknown> {
  return runCase(input as { case: string }, row.repo);
}
