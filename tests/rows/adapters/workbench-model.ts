// Adapter for workbench model rows that need locale switching, fake DesktopBridge,
// class instances (DesktopError, TerminalInputQueue, KeystrokeMarks), or spy stubs.
// All apps/workbench/src and apps/desktop/src imports are dynamic so root tsc (NodeNext)
// never parses extensionless bundler-mode imports inside apps/.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Row } from '../../rows.test.js';

type AnyRecord = Record<string, unknown>;
type ModuleMap = Record<string, unknown>;

async function load(repo: string, rel: string): Promise<ModuleMap> {
  return (await import(pathToFileURL(join(repo, rel)).href)) as ModuleMap;
}

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

function makeBridge(
  initial: { seq: number; connected: boolean; snapshot: AnyRecord },
  onCommand?: (
    command: AnyRecord,
    state: {
      update: (snapshot: AnyRecord) => void;
      current: () => { seq: number; connected: boolean; snapshot: AnyRecord };
    },
  ) => Promise<unknown> | unknown,
) {
  let current = initial;
  const commands: AnyRecord[] = [];
  let listener: ((update: typeof initial) => void) | undefined;
  const update = (snapshot: AnyRecord) => {
    current = { seq: current.seq + 1, connected: true, snapshot };
    listener?.(current);
  };
  const host = {
    update,
    commands,
    async runtimeCommand(command: AnyRecord) {
      commands.push(command);
      if (onCommand)
        return onCommand(command, { update, current: () => current });
      return { id: command.id, ok: true };
    },
    async runtimeState() {
      return current;
    },
    onRuntime(callback: (next: typeof initial) => void) {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
  };
  return host;
}

function makePtyHost() {
  const written: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const writer = (
    name: string,
    opts: { blocked?: () => string | undefined; manual?: boolean } = {},
  ) => {
    const pending: Array<{
      item: { kind: 'data'; data: string } | { kind: 'paste'; text: string };
      resolve: () => void;
      reject: (reason: unknown) => void;
    }> = [];
    const errors: Array<{ item: unknown; phase: string }> = [];
    const value = {
      blocked: () => opts.blocked?.(),
      write: (
        item: { kind: 'data'; data: string } | { kind: 'paste'; text: string },
      ) => {
        inFlight++;
        mostInFlight = Math.max(mostInFlight, inFlight);
        return new Promise<void>((resolve, reject) => {
          const entry = {
            item,
            resolve: () => {
              inFlight--;
              written.push(
                item.kind === 'data' ? item.data : `[paste ${item.text}]`,
              );
              resolve();
            },
            reject: (reason: unknown) => {
              inFlight--;
              reject(reason);
            },
          };
          pending.push(entry);
          if (!opts.manual) queueMicrotask(() => entry.resolve());
        });
      },
      onError: (_reason: unknown, item: unknown, phase: string) => {
        errors.push({ item, phase });
      },
    };
    return { name, value, pending, errors };
  };
  return { writer, written, mostInFlight: () => mostInFlight };
}

function makeManualClock() {
  const due: Array<{ run: () => void; cancelled: boolean }> = [];
  return {
    clock: {
      schedule: (run: () => void) => {
        const entry = { run, cancelled: false };
        due.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
    elapse: () => {
      for (const entry of due.splice(0)) if (!entry.cancelled) entry.run();
    },
  };
}

async function withLocale<T>(
  repo: string,
  locale: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const i18n = await load(repo, 'apps/workbench/src/i18n/index.ts');
  const setLanguage = i18n.setLanguage as (lang: string) => void;
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as AnyRecord).window;
  try {
    setLanguage(locale);
    return await fn();
  } finally {
    setLanguage('en');
    if (hadWindow) (globalThis as AnyRecord).window = prevWindow;
    else delete (globalThis as AnyRecord).window;
  }
}

export async function run(
  input: unknown,
  row: Row & { repo: string },
): Promise<unknown> {
  const [scenario, arg] = input as [string, AnyRecord];
  const { repo } = row;

  switch (scenario) {
    case 'archive-block-zh': {
      return withLocale(repo, 'zh-CN', async () => {
        const { LiveRuntime } = (await load(
          repo,
          'apps/workbench/src/model/live.ts',
        )) as {
          LiveRuntime: new (
            host: unknown,
            update: unknown,
          ) => {
            request: (kind: string, payload?: AnyRecord) => Promise<unknown>;
          };
        };
        const { archiveBlockReason } = (await load(
          repo,
          'apps/workbench/src/model/session-management.ts',
        )) as {
          archiveBlockReason: (
            snapshot: AnyRecord,
            session: AnyRecord,
          ) => string | undefined;
        };
        const { createFixtures } = (await load(
          repo,
          'apps/workbench/src/preview/fixtures.ts',
        )) as { createFixtures: () => AnyRecord };
        const snapshot = createFixtures();
        snapshot.runtime = { connected: true, configured: true };
        snapshot.activeSessionId = 'session1';
        snapshot.loopsAtWork = ['session2'];
        snapshot.goalsAtWork = ['session1'];
        const sessions = snapshot.sessions as AnyRecord[];
        const looping = sessions.find((s) => s.id === 'session2')!;
        const withGoal = sessions.find((s) => s.id === 'session1')!;
        const update = { seq: 0, connected: true, snapshot };
        const host = makeBridge(update, (command) => ({
          id: command.id,
          ok: false,
          error: 'stop this session before archiving it',
        }));
        const runtime = new LiveRuntime(host, update);
        let refusedMessage = '';
        try {
          await runtime.request('archive-session', {
            id: 'session2',
            archived: true,
          });
        } catch (err) {
          refusedMessage = (err as Error).message;
        }
        return {
          loopReason: archiveBlockReason(snapshot, looping) ?? '',
          goalReason: archiveBlockReason(snapshot, withGoal) ?? '',
          refusedMessage,
        };
      });
    }

    case 'browser-ring-turn-not-started': {
      const { browserRing, currentTurnTools } = (await load(
        repo,
        'apps/workbench/src/model/browser.ts',
      )) as {
        browserRing: (input: AnyRecord) => string;
        currentTurnTools: (messages: unknown[]) => unknown[];
      };
      const tools = currentTurnTools(arg.messages as unknown[]);
      return {
        tools,
        notStarted: browserRing({
          control: 'shared',
          sessionState: 'waiting',
          turnStarted: false,
          tools,
        }),
        started: browserRing({
          control: 'shared',
          sessionState: 'waiting',
          turnStarted: true,
          tools,
        }),
        operating: browserRing({
          control: 'shared',
          operating: true,
          sessionState: 'waiting',
          turnStarted: false,
          tools,
        }),
      };
    }

    case 'command-notice-lifecycle': {
      const { LiveRuntime } = (await load(
        repo,
        'apps/workbench/src/model/live.ts',
      )) as {
        LiveRuntime: new (
          host: unknown,
          update: unknown,
        ) => {
          appendNotice: (sessionId: string, text: string) => void;
          subscribe: (cb: () => void) => () => void;
          getSnapshot: () => {
            activeSessionId: string;
            sessions: Array<{
              id: string;
              messages: AnyRecord[];
              leafId?: string;
            }>;
          };
        };
      };
      const { createFixtures } = (await load(
        repo,
        'apps/workbench/src/preview/fixtures.ts',
      )) as { createFixtures: () => AnyRecord };
      const live = () => {
        const snapshot = createFixtures();
        snapshot.runtime = { connected: true, configured: true };
        const update = { seq: 0, connected: true, snapshot };
        const host = makeBridge(update);
        return { runtime: new LiveRuntime(host, update), host };
      };
      const sessionOf = (rt: InstanceType<typeof LiveRuntime>, id: string) =>
        rt.getSnapshot().sessions.find((s) => s.id === id)!;
      const kept = (rt: InstanceType<typeof LiveRuntime>, id: string) =>
        sessionOf(rt, id).messages.filter((m) =>
          String(m.id).startsWith('command-'),
        );

      const s1 = live();
      const asking = s1.runtime.getSnapshot().activeSessionId;
      const before = sessionOf(s1.runtime, asking).messages.length;
      let heard = 0;
      s1.runtime.subscribe(() => heard++);
      s1.runtime.appendNotice(asking, 'unknown command /hub');
      const s1Msgs = sessionOf(s1.runtime, asking).messages;
      const s1Added = {
        heard,
        delta: s1Msgs.length - before,
        role: s1Msgs.at(-1)?.role,
        text: s1Msgs.at(-1)?.text,
      };
      s1.host.update(structuredClone(createFixtures()));
      const s1AfterRepublish = {
        keptCount: kept(s1.runtime, asking).length,
        inSession2: sessionOf(s1.runtime, 'session2').messages.some(
          (m) => m.text === 'unknown command /hub',
        ),
      };

      const s2 = live();
      s2.runtime.appendNotice('session2', 'mode · plan');
      const s2Other = sessionOf(s2.runtime, 'session2').messages.at(-1);
      const otherSessionOnly = {
        differentFromActive:
          s2.runtime.getSnapshot().activeSessionId !== 'session2',
        role: s2Other?.role,
        text: s2Other?.text,
        inSession1: sessionOf(s2.runtime, 'session1').messages.some(
          (m) => m.text === 'mode · plan',
        ),
      };

      const s3 = live();
      const transcriptLen = sessionOf(s3.runtime, 'session2').messages.length;
      s3.runtime.appendNotice('session2', 'first answer');
      s3.runtime.appendNotice('session2', 'second answer');
      s3.host.update(structuredClone(createFixtures()));
      const orderKept = sessionOf(s3.runtime, 'session2')
        .messages.slice(transcriptLen)
        .map((m) => m.text);

      const s4 = live();
      s4.runtime.appendNotice('session2', 'transcript restored');
      const branchSnap = structuredClone(createFixtures());
      const branch = (branchSnap.sessions as AnyRecord[]).find(
        (s) => s.id === 'session2',
      )!;
      branch.messages = (branch.messages as AnyRecord[]).filter(
        (m) => m.id !== 'review2',
      );
      branch.leafId = 'review1';
      s4.host.update(branchSnap);
      const hiddenWithBranch = kept(s4.runtime, 'session2').length;

      const s5 = live();
      s5.runtime.appendNotice('session3', 'session renamed');
      const goneSnap = structuredClone(createFixtures());
      goneSnap.sessions = (goneSnap.sessions as AnyRecord[]).filter(
        (s) => s.id !== 'session3',
      );
      s5.host.update(goneSnap);
      s5.runtime.appendNotice('session3', 'late answer');
      s5.host.update(structuredClone(createFixtures()));
      const droppedWithSession = kept(s5.runtime, 'session3').length;

      const s6 = live();
      s6.runtime.appendNotice('session3', 'no previous session');
      const laterSnap = structuredClone(createFixtures());
      const empty = (laterSnap.sessions as AnyRecord[]).find(
        (s) => s.id === 'session3',
      )!;
      empty.messages = [
        {
          id: 'later1',
          parentId: null,
          role: 'user',
          text: 'a message asked after the answer',
          at: 'today',
        },
      ];
      s6.host.update(laterSnap);
      const firstEmpty = sessionOf(s6.runtime, 'session3').messages[0]!;
      const emptyAboveLater = {
        role: firstEmpty.role,
        text: firstEmpty.text,
      };

      return {
        s1Added,
        s1AfterRepublish,
        otherSessionOnly,
        orderKept,
        hiddenWithBranch,
        droppedWithSession,
        emptyAboveLater,
      };
    }

    case 'command-notice-passing':
    case 'command-notice-goal-review': {
      const { LiveRuntime } = (await load(
        repo,
        'apps/workbench/src/model/live.ts',
      )) as {
        LiveRuntime: new (
          host: unknown,
          update: unknown,
        ) => {
          appendNotice: (sessionId: string, text: string) => void;
          getSnapshot: () => { sessions: Array<{ id: string } & AnyRecord> };
        };
      };
      const { visibleMessages } = (await load(
        repo,
        'apps/workbench/src/model/state.ts',
      )) as { visibleMessages: (session: AnyRecord) => AnyRecord[] };
      const { createFixtures } = (await load(
        repo,
        'apps/workbench/src/preview/fixtures.ts',
      )) as { createFixtures: () => AnyRecord };
      const makeRow = (id: string, more: AnyRecord = {}) => ({
        id,
        parentId: null,
        role: 'assistant',
        text: id,
        at: '2026-12-27T10:00:00.000Z',
        ...more,
      });
      const callRow = (
        id: string,
        status: 'running' | 'success',
        result = '',
      ) =>
        makeRow(result || `answer:${id}`, {
          parentId: 'answer',
          role: 'tool',
          tool: { id, name: 'execute', input: {}, output: '', status },
        });
      const passing = (word: string, more: AnyRecord = {}) =>
        makeRow(`${word}-${randomUUID()}`, { text: word, ...more });
      const transcript = () => {
        const snapshot = createFixtures();
        snapshot.runtime = { connected: true, configured: true };
        const update = { seq: 0, connected: true, snapshot };
        const host = makeBridge(update);
        const runtime = new LiveRuntime(host, update);
        return {
          say: (text: string) => runtime.appendNotice('session3', text),
          shows(messages: AnyRecord[], state = 'waiting') {
            const next = structuredClone(createFixtures());
            const session = (next.sessions as AnyRecord[]).find(
              (item) => item.id === 'session3',
            )!;
            session.messages = structuredClone(messages);
            session.branchIds = messages.map((m) => m.id);
            session.state = state;
            host.update(next);
            const found = runtime
              .getSnapshot()
              .sessions.find((s) => s.id === 'session3')!;
            return visibleMessages(found).map((m) => m.text);
          },
        };
      };

      if (scenario === 'command-notice-goal-review') {
        const { say, shows } = transcript();
        const done = [makeRow('asked', { role: 'user' }), makeRow('answer')];
        const reviewed = passing('local-tools', {
          role: 'notice',
          text: 'review',
        });
        shows([...done, reviewed, passing('stream')]);
        say('goal paused');
        shows([...done, reviewed], 'idle');
        say('goal active');
        return {
          withReview: shows([...done, reviewed, makeRow('next')]),
          afterRestart: shows([...done, makeRow('next')]),
        };
      }

      const calls = transcript();
      const asked = makeRow('asked', { role: 'user' });
      const answer = makeRow('answer');
      calls.shows([
        asked,
        answer,
        callRow('c1', 'running'),
        callRow('c2', 'running'),
      ]);
      calls.say('goal paused');
      const results = [
        { ...callRow('c1', 'success', 'r1'), text: 'r1' },
        { ...callRow('c2', 'success', 'r2'), text: 'r2', parentId: 'r1' },
      ];
      const stop = passing('interrupted', { role: 'notice', text: 'stopped' });
      const withStop = calls.shows([asked, answer, ...results, stop], 'idle');
      calls.say('goal active');
      calls.shows([asked, answer, ...results], 'idle');
      const resumedNext = calls.shows([
        asked,
        answer,
        ...results,
        makeRow('next'),
      ]);
      const switchedBranch = calls.shows([asked]);

      const streamResults: Record<string, unknown> = {};
      for (const kept of [true, false]) {
        const t = transcript();
        t.shows([asked, passing('stream')]);
        t.say('goal paused');
        const between = t.shows([asked]);
        const ans = kept ? [makeRow('answer')] : [];
        const s = passing('interrupted', { role: 'notice', text: 'stopped' });
        const stopped = t.shows([asked, ...ans, s], 'idle');
        t.say('goal active');
        const resumed = t.shows([asked, ...ans, makeRow('next')]);
        streamResults[kept ? 'kept' : 'dropped'] = {
          between,
          stopped,
          resumed,
        };
      }

      const alone = transcript();
      alone.shows([passing('stream')]);
      alone.say('goal paused');
      alone.shows([passing('interrupted', { role: 'notice' })], 'idle');
      alone.say('goal active');
      const goalAlone = alone.shows([makeRow('next')]);

      return {
        whileCallsRun: { withStop, resumedNext, switchedBranch },
        whileAnswerWritten: streamResults,
        goalAlone,
      };
    }

    case 'format-desktop-error-zh': {
      return withLocale(repo, 'zh-CN', async () => {
        const { DesktopError } = (await load(
          repo,
          'apps/desktop/src/desktop-error.ts',
        )) as { DesktopError: new (num: number, msg: string) => Error };
        const { formatDesktopError } = (await load(
          repo,
          'apps/workbench/src/model/desktop-error-text.ts',
        )) as { formatDesktopError: (err: unknown) => AnyRecord };
        const formatted = formatDesktopError(
          new DesktopError(arg.code as number, arg.message as string),
        );
        const plain = formatDesktopError(new Error(arg.message as string));
        return {
          numbered: formatted,
          plain: {
            headline: plain.headline,
            number: plain.number ?? null,
          },
        };
      });
    }

    case 'request-reason-zh': {
      return withLocale(repo, 'zh-CN', async () => {
        const { requestReason } = (await load(
          repo,
          'apps/workbench/src/model/reasons.ts',
        )) as { requestReason: (reason?: string) => string };
        return (arg.reasons as string[]).map((r) => requestReason(r));
      });
    }

    case 'focus-marked-field': {
      const { focusMarkedField } = (await load(
        repo,
        'apps/workbench/src/model/dialog-focus.ts',
      )) as {
        focusMarkedField: (
          root: {
            querySelector: (sel: string) => { focus: () => void } | null;
          },
          event: { preventDefault: () => void },
        ) => boolean;
      };
      let selectorSeen = '';
      let markedPrevented = false;
      let markedFocused = false;
      const markedReturned = focusMarkedField(
        {
          querySelector: (sel) => {
            selectorSeen = sel;
            return {
              focus: () => {
                markedFocused = true;
              },
            };
          },
        },
        {
          preventDefault: () => {
            markedPrevented = true;
          },
        },
      );
      let absentPrevented = false;
      const absentReturned = focusMarkedField(
        { querySelector: () => null },
        {
          preventDefault: () => {
            absentPrevented = true;
          },
        },
      );
      return {
        marked: {
          returned: markedReturned,
          selector: selectorSeen,
          prevented: markedPrevented,
          focused: markedFocused,
        },
        absent: {
          returned: absentReturned,
          prevented: absentPrevented,
        },
      };
    }

    case 'live-goal-refusal-restores-draft': {
      const { LiveRuntime } = (await load(
        repo,
        'apps/workbench/src/model/live.ts',
      )) as {
        LiveRuntime: new (
          host: unknown,
          update: unknown,
        ) => {
          getSnapshot: () => {
            activeSessionId: string;
            sessions: Array<{ id: string; draft: string }>;
          };
          updateSessionView: (id: string, patch: { draft: string }) => void;
          send: (mode: string) => Promise<void>;
        };
      };
      const { createFixtures } = (await load(
        repo,
        'apps/workbench/src/preview/fixtures.ts',
      )) as { createFixtures: () => AnyRecord };
      const snapshot = createFixtures();
      snapshot.runtime = { connected: true, configured: true };
      const update = { seq: 0, connected: true, snapshot };
      let responder: (command: AnyRecord) => AnyRecord = (c) => ({
        id: c.id,
        ok: true,
      });
      const host = makeBridge(update, (command) => responder(command));
      const runtime = new LiveRuntime(host, update);
      const id = runtime.getSnapshot().activeSessionId;
      const draft = () =>
        runtime.getSnapshot().sessions.find((item) => item.id === id)!.draft;
      const type = (text: string) =>
        runtime.updateSessionView(id, { draft: text });
      const sendExpectReject = async () => {
        try {
          await runtime.send('steering');
          return '';
        } catch (err) {
          return (err as Error).message;
        }
      };

      let clearedWhilePending = false;
      responder = (c) => {
        clearedWhilePending = draft() === '';
        return {
          id: c.id,
          ok: false,
          error: 'a goal is active · /goal pause or /goal clear first',
          errorCode: 'goal-text-refused',
        };
      };
      type('/goal  port the printer');
      const err1 = await sendExpectReject();
      const restored = draft();
      const payload = host.commands.at(-1)?.payload;

      responder = (c) => {
        type('a message');
        return {
          id: c.id,
          ok: false,
          error: 'a goal is active',
          errorCode: 'goal-text-refused',
        };
      };
      type('/goal port the printer');
      await sendExpectReject();
      const keptMeanwhile = draft();

      responder = (c) => ({
        id: c.id,
        ok: false,
        error: 'trust this workspace before running Circle',
        errorCode: 'folder-untrusted',
      });
      const untrustedRestored: string[] = [];
      for (const line of [
        '/goal port the printer',
        '/goal edit --budget 5 port it',
        '/goal resume please',
      ]) {
        type(line);
        await sendExpectReject();
        untrustedRestored.push(draft());
      }
      type('/goal resume');
      await sendExpectReject();
      const untrustedBare = draft();

      responder = (c) => ({
        id: c.id,
        ok: false,
        error: 'out of budget · /goal edit --budget N',
        errorCode: 'goal-refused',
      });
      type('/goal resume');
      await sendExpectReject();
      const goalRefusedBare = draft();

      return {
        err1,
        clearedWhilePending,
        restored,
        payload,
        keptMeanwhile,
        untrustedRestored,
        untrustedBare,
        goalRefusedBare,
      };
    }

    case 'live-stopped-runtime-zh': {
      return withLocale(repo, 'zh-CN', async () => {
        const { LiveRuntime } = (await load(
          repo,
          'apps/workbench/src/model/live.ts',
        )) as {
          LiveRuntime: new (
            host: unknown,
            update: unknown,
          ) => {
            getSnapshot: () => AnyRecord & {
              activeSessionId: string;
              sessions: Array<{ id: string; actionError?: string }>;
              runtime?: { connected?: boolean };
            };
            request: (kind: string) => Promise<unknown>;
          };
        };
        const { createFixtures } = (await load(
          repo,
          'apps/workbench/src/preview/fixtures.ts',
        )) as { createFixtures: () => AnyRecord };
        const live = () => {
          const snapshot = createFixtures();
          snapshot.runtime = { connected: true, configured: true };
          const update = { seq: 0, connected: true, snapshot };
          const host = makeBridge(update);
          return { runtime: new LiveRuntime(host, update), host };
        };
        const stopped = (snapshot: AnyRecord) => {
          const next = structuredClone(snapshot);
          next.runtime = {
            connected: false,
            configured: true,
            error: 'Circle runtime exited (1)',
            stopped: {
              reason: 'exited',
              code: '1',
              restarting: true,
              at: '2026-10-19T00:00:00.000Z',
            },
          };
          return next;
        };
        const wrapped = (msg: string) =>
          Error(
            `Error invoking remote method 'circle:runtime-command': Error: ${msg}`,
          );
        const actionError = (rt: InstanceType<typeof LiveRuntime>) =>
          rt
            .getSnapshot()
            .sessions.find((r) => r.id === rt.getSnapshot().activeSessionId)
            ?.actionError;
        const callAbort = async (rt: InstanceType<typeof LiveRuntime>) => {
          try {
            await rt.request('abort');
            return '';
          } catch (err) {
            return (err as Error).message;
          }
        };

        const a = live();
        a.host.runtimeCommand = async () => {
          a.host.update(stopped(a.runtime.getSnapshot()));
          throw wrapped('Circle runtime exited (1)');
        };
        const updateBeforeMsg = await callAbort(a.runtime);
        const updateBeforeAction = actionError(a.runtime);

        const rejectBefore: AnyRecord[] = [];
        for (const said of [
          'Circle runtime exited (1)',
          'runtime disconnected',
        ]) {
          const b = live();
          const state = await b.host.runtimeState();
          b.host.runtimeState = async () => ({
            seq: state.seq + 1,
            connected: false,
            snapshot: stopped(state.snapshot),
          });
          b.host.runtimeCommand = async () => {
            throw wrapped(said);
          };
          rejectBefore.push({
            said,
            message: await callAbort(b.runtime),
            actionError: actionError(b.runtime),
            connected: b.runtime.getSnapshot().runtime?.connected,
          });
        }

        const c = live();
        const failure = wrapped('the folder is not open');
        c.host.runtimeCommand = async () => {
          throw failure;
        };
        const otherMsg = await callAbort(c.runtime);
        return {
          updateBefore: {
            message: updateBeforeMsg,
            actionError: updateBeforeAction,
          },
          rejectBefore,
          other: {
            message: otherMsg,
            actionError: actionError(c.runtime),
            connected: c.runtime.getSnapshot().runtime?.connected,
          },
        };
      });
    }

    case 'shortcut-matching-action': {
      const { effectiveBindings, matchingAction } = (await load(
        repo,
        'apps/workbench/src/model/shortcuts.ts',
      )) as {
        effectiveBindings: (o: AnyRecord) => AnyRecord;
        matchingAction: (
          event: AnyRecord,
          bindings: AnyRecord,
          mac: boolean,
        ) => string | undefined;
      };
      return matchingAction(
        arg.event as AnyRecord,
        effectiveBindings({}),
        arg.mac as boolean,
      );
    }

    case 'recent-sessions-order': {
      const {
        recentSessions,
        sessionActivityAt,
        sessionHasContent,
        sessionOrderAt,
      } = (await load(
        repo,
        'apps/workbench/src/model/session-management.ts',
      )) as {
        recentSessions: (sessions: AnyRecord[]) => Array<{ id: string }>;
        sessionActivityAt: (session: AnyRecord) => string;
        sessionHasContent: (s: AnyRecord) => boolean;
        sessionOrderAt: (session: AnyRecord) => number;
      };
      const { PreviewRuntime } = (await load(
        repo,
        'apps/workbench/src/model/state.ts',
      )) as {
        PreviewRuntime: new () => {
          getSnapshot: () => { sessions: AnyRecord[] };
        };
      };
      const base = new PreviewRuntime()
        .getSnapshot()
        .sessions.find(sessionHasContent)!;
      const baseMsg = (base.messages as AnyRecord[])[0]!;
      const msg = (id: string, role: string, at: string) => ({
        ...baseMsg,
        id,
        role,
        at,
        text: id,
      });
      const sess = (id: string, messages: AnyRecord[]) => ({
        ...base,
        id,
        messages,
        archivedAt: undefined,
        updatedAt: '2026-11-05T10:00:00.000Z',
      });
      let a = sess('a', [msg('a-ask', 'user', '2026-11-05T10:00:00.000Z')]);
      const b0 = sess('b', [msg('b-ask', 'user', '2026-11-05T10:01:00.000Z')]);
      let b = b0;
      const initialOrder = recentSessions([a, b]).map((r) => r.id);
      const streamedOrders: string[][] = [];
      for (let step = 0; step < 6; step++) {
        const at = new Date(
          Date.parse('2026-11-05T10:02:00.000Z') + step * 1000,
        ).toISOString();
        if (step % 2)
          a = { ...a, messages: [...a.messages, msg(`a${step}`, 'tool', at)] };
        else
          b = {
            ...b,
            messages: [...b.messages, msg(`b${step}`, 'assistant', at)],
          };
        streamedOrders.push(recentSessions([a, b]).map((r) => r.id));
      }
      const activityMoved =
        sessionActivityAt(a) !== (a.messages[0] as AnyRecord).at;
      a = {
        ...a,
        messages: [
          ...a.messages,
          msg('a-again', 'user', '2026-11-05T10:05:00.000Z'),
        ],
      };
      const afterUserOrder = recentSessions([a, b]).map((r) => r.id);
      const fresh = sess('fresh', [
        msg('hello', 'assistant', '2026-11-05T09:00:00.000Z'),
      ]);
      return {
        initialOrder,
        streamedOrders,
        activityMoved,
        afterUserOrder,
        orderAtA: sessionOrderAt(a),
        orderAtFresh: sessionOrderAt(fresh),
      };
    }

    case 'terminal-input-burst': {
      const { TerminalInputQueue } = (await load(
        repo,
        'apps/workbench/src/model/terminal-input.ts',
      )) as { TerminalInputQueue: new (id: string) => AnyRecord };
      const pty = makePtyHost();
      const queue = new TerminalInputQueue('terminal-1') as {
        attach: (w: unknown) => () => void;
        receive: (item: unknown) => void;
      };
      const screen = pty.writer('screen', { manual: true });
      queue.attach(screen.value);
      queue.receive({ kind: 'data', data: 'a' });
      queue.receive({ kind: 'data', data: 'bc' });
      queue.receive({ kind: 'data', data: '\r' });
      const inFlightAfterBurst = screen.pending.length;
      screen.pending[0]!.resolve();
      await settle();
      screen.pending[1]!.resolve();
      await settle();
      return {
        inFlightAfterBurst,
        writes: pty.written,
        mostInFlight: pty.mostInFlight(),
      };
    }

    case 'terminal-input-handoff-and-sharing': {
      const { TerminalInputQueue, terminalInputQueue } = (await load(
        repo,
        'apps/workbench/src/model/terminal-input.ts',
      )) as {
        TerminalInputQueue: new (
          id: string,
          opts?: AnyRecord,
        ) => {
          attach: (w: unknown) => () => void;
          receive: (item: unknown) => void;
        };
        terminalInputQueue: (
          owner: string,
          id: string,
          epoch: string,
        ) => {
          attach: (w: unknown) => () => void;
          receive: (item: unknown) => void;
        };
      };
      const pty = makePtyHost();
      let next: ReturnType<typeof pty.writer> | undefined;
      let detachFirst = () => {};
      let swapped = false;
      const queue = new TerminalInputQueue('terminal-1', {
        onPhase: (record: { phase: string }) => {
          if (record.phase !== 'write-start' || swapped) return;
          swapped = true;
          detachFirst();
          next = pty.writer('second', { manual: true });
          queue.attach(next.value);
        },
      });
      const first = pty.writer('first', { manual: true });
      detachFirst = queue.attach(first.value);
      queue.receive({ kind: 'data', data: 'echo ' });
      queue.receive({ kind: 'data', data: 'one\r' });
      queue.receive({ kind: 'data', data: 'echo two\r' });
      const third = pty.writer('third', { manual: true });
      queue.attach(third.value);
      const thirdBefore = third.pending.length;
      next!.pending[0]!.resolve();
      await settle();
      const nextAfter = next!.pending.length;
      third.pending[0]!.resolve();
      await settle();
      const handoff = {
        firstPending: first.pending.length,
        thirdBefore,
        nextAfter,
        written: pty.written.join(''),
        mostInFlight: pty.mostInFlight(),
      };

      const pty2 = makePtyHost();
      const one = terminalInputQueue('A', 'terminal-9', 'epoch-1');
      const sameBefore =
        terminalInputQueue('A', 'terminal-9', 'epoch-1') === one;
      const diffEpoch =
        terminalInputQueue('A', 'terminal-9', 'epoch-2') !== one;
      const screen = pty2.writer('screen', { manual: true });
      const detach = one.attach(screen.value);
      one.receive({ kind: 'data', data: 'x' });
      one.receive({ kind: 'data', data: 'y' });
      detach();
      const sameWhileWriting =
        terminalInputQueue('A', 'terminal-9', 'epoch-1') === one;
      screen.pending[0]!.resolve();
      await settle();
      screen.pending[1]!.resolve();
      await settle();
      const releasedWhenIdle =
        terminalInputQueue('A', 'terminal-9', 'epoch-1') !== one;

      return {
        handoff,
        sharing: {
          sameBefore,
          diffEpoch,
          sameWhileWriting,
          written: pty2.written.join(''),
          releasedWhenIdle,
        },
      };
    }

    case 'terminal-input-keystroke-marks': {
      const { KeystrokeMarks, TerminalInputQueue } = (await load(
        repo,
        'apps/workbench/src/model/terminal-input.ts',
      )) as {
        KeystrokeMarks: new () => {
          mark: (k: object) => void;
          typed: (k: object) => boolean;
        };
        TerminalInputQueue: new (id: string) => {
          attach: (w: unknown) => () => void;
          receive: (item: unknown) => void;
        };
      };
      const pty = makePtyHost();
      const queue = new TerminalInputQueue('terminal-1');
      queue.attach(pty.writer('screen').value);
      const marks = new KeystrokeMarks();
      const fromXterm = (keystroke: object, data: string) => {
        if (!marks.typed(keystroke)) queue.receive({ kind: 'data', data });
      };
      const first = {};
      marks.mark(first);
      queue.receive({ kind: 'data', data: 'l' });
      fromXterm({}, 'l');
      fromXterm(first, 'l');
      await settle();
      return pty.written.join('');
    }

    case 'terminal-input-gone-and-exited': {
      const { TerminalInputQueue } = (await load(
        repo,
        'apps/workbench/src/model/terminal-input.ts',
      )) as {
        TerminalInputQueue: new (
          id: string,
          opts?: AnyRecord,
        ) => {
          attach: (w: unknown) => () => void;
          receive: (item: unknown) => void;
          pending: number;
          attached: boolean;
        };
      };
      const pty1 = makePtyHost();
      const records1: Array<{ phase: string }> = [];
      const q1 = new TerminalInputQueue('terminal-1', {
        onPhase: (r: { phase: string }) => records1.push(r),
      });
      const first = pty1.writer('first', { manual: true });
      const detach = q1.attach(first.value);
      q1.receive({ kind: 'data', data: 'ls' });
      q1.receive({ kind: 'paste', text: 'pasted' });
      q1.receive({ kind: 'data', data: ' -la\r' });
      detach();
      first.pending[0]!.resolve();
      await settle();
      first.pending[1]!.resolve();
      await settle();
      first.pending[2]!.resolve();
      await settle();
      const goneWritten = [...pty1.written];
      const pendingAfter = q1.pending;
      const attachedAfter = q1.attached;
      const later = pty1.writer('later');
      q1.attach(later.value);
      q1.receive({ kind: 'data', data: 'pwd\r' });
      await settle();

      const pty2 = makePtyHost();
      const records2: AnyRecord[] = [];
      const q2 = new TerminalInputQueue('terminal-1', {
        onPhase: (r: AnyRecord) => records2.push(r),
      });
      let status = 'running';
      const screen = pty2.writer('screen', {
        blocked: () =>
          status === 'running' ? undefined : 'terminal is not running',
      });
      q2.attach(screen.value);
      q2.receive({ kind: 'data', data: 'exit\r' });
      await settle();
      status = 'exited';
      q2.receive({ kind: 'data', data: 'ls\r' });
      await settle();

      return {
        gone: {
          goneWritten,
          pendingAfter,
          attachedAfter,
          allWritten: pty1.written,
          writeDoneCount: records1.filter((r) => r.phase === 'write-done')
            .length,
        },
        exited: {
          written: pty2.written.join(''),
          lastRecord: records2.at(-1),
          errors: screen.errors,
        },
      };
    }

    case 'terminal-input-stalled-and-refused': {
      const { TerminalInputQueue } = (await load(
        repo,
        'apps/workbench/src/model/terminal-input.ts',
      )) as {
        TerminalInputQueue: new (
          id: string,
          opts?: AnyRecord,
        ) => {
          attach: (w: unknown) => () => void;
          receive: (item: unknown) => void;
        };
      };
      const pty1 = makePtyHost();
      const time = makeManualClock();
      const records1: Array<{ phase: string; bytes: number; reason?: string }> =
        [];
      const q1 = new TerminalInputQueue('terminal-1', {
        onPhase: (r: { phase: string; bytes: number; reason?: string }) =>
          records1.push(r),
        clock: time.clock,
      });
      const s1 = pty1.writer('screen', { manual: true });
      q1.attach(s1.value);
      q1.receive({ kind: 'data', data: 'a' });
      q1.receive({ kind: 'data', data: 'bc' });
      time.elapse();
      q1.receive({ kind: 'data', data: 'd' });
      s1.pending[0]!.resolve();
      await settle();
      q1.receive({ kind: 'data', data: 'e' });
      await settle();
      s1.pending[1]!.resolve();
      await settle();

      const pty2 = makePtyHost();
      const records2: Array<{ phase: string; bytes: number; reason?: string }> =
        [];
      const q2 = new TerminalInputQueue('terminal-1', {
        onPhase: (r: { phase: string; bytes: number; reason?: string }) =>
          records2.push(r),
        clock: makeManualClock().clock,
      });
      const s2 = pty2.writer('screen', { manual: true });
      q2.attach(s2.value);
      q2.receive({ kind: 'data', data: 'a' });
      q2.receive({ kind: 'data', data: 'bc' });
      s2.pending[0]!.reject(new Error('terminal is not running'));
      await settle();

      return {
        stalled: {
          dropped: records1
            .filter((r) => r.phase === 'dropped')
            .map(({ bytes, reason }) => ({ bytes, reason })),
          errorPhases: s1.errors.map((e) => e.phase),
          written: pty1.written,
        },
        refused: {
          pendingLength: s2.pending.length,
          events: records2
            .filter((r) => r.phase !== 'received')
            .map(({ phase, bytes, reason }) => ({ phase, bytes, reason })),
          errorPhases: s2.errors.map((e) => e.phase),
        },
      };
    }

    default:
      throw new Error(`unknown workbench-model scenario: ${scenario}`);
  }
}
