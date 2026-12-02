// What a compaction does to the device terminals of its conversation in the terminal
// interface: nothing. The conversation's view owns them (SessionApp keeps one
// TerminalSessions for each runtime) under the conversation's id, and a compaction writes a
// summary and a history file. Both the compaction the person asks for and the automatic one
// of a turn leave the two consoles open, listed and typed to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionApp } from '../src/tui/session_app.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import type { Message } from '../src/types.js';
import type {
  Connector,
  TerminalTransport,
} from '../src/terminal/transport.js';
import { cleanup, scratch, summaryOf } from './helpers.js';

const reply = (message: Partial<Message> & { id: string }) => ({
  message: { role: 'assistant' as const, content: '', ...message },
});

test(
  'a compaction in the terminal interface, the asked one and the automatic one, leaves the conversation its device terminals',
  { timeout: 60_000 },
  async (t) => {
    const root = scratch(t);
    const settings = trustFolder(defaultSettings(), root);
    const typed: string[] = [];
    let cut = 0;
    const device: Connector = async () => {
      let receive: ((bytes: Buffer) => void) | undefined;
      const transport: TerminalTransport = {
        onData: (handler) => {
          receive = handler;
        },
        onEnd: () => {},
        write: (bytes) => {
          typed.push(Buffer.from(bytes).toString());
          receive?.(Buffer.from('ok\r\n'));
        },
        resize: () => {},
        close: () => {
          cut++;
        },
      };
      return { transport };
    };
    // A message the test adds weighs what the test says, so the automatic compaction starts
    // where it wants it
    const model = Object.assign(
      new ScriptedModel([
        reply({ id: 'summary-1', content: summaryOf('asked for') }),
        reply({ id: 'summary-2', content: summaryOf('automatic') }),
        reply({
          id: 'call',
          tool_calls: [
            {
              id: 'send',
              name: 'terminal_send',
              args: { session: 't2', text: 'printf ok', enter: true },
            },
          ],
        }),
        reply({ id: 'done', content: 'done' }),
      ]),
      {
        estimateInput: (request: { messages: Message[] }) =>
          1500 +
          request.messages.reduce(
            (sum, message) =>
              sum +
              (message.id.startsWith('heavy-')
                ? 14000
                : Math.ceil(message.content.length / 4)),
            0,
          ),
      },
    );
    const app = new SessionApp(root, root, settings);
    const ui = app as never as Record<string, any>;
    ui.screen.render = () => {};
    await app.attach({
      workspace: root,
      home: root,
      settings,
      model,
      headless: true,
    });
    cleanup(t, async () => {
      ui.off?.();
      ui.offSignals?.();
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
      await app.runtime?.close();
      for (const manager of ui.terminals.values()) manager.close();
    });
    const runtime = app.runtime!;
    const id = runtime.session.id;
    // The view's own manager, with its real connectors, stands down for a fake device
    const manager = ui.terminalManager;
    manager.options.connectors.telnet = device;
    for (const host of ['sw1.lan', 'sw2.lan'])
      await manager.request(
        id,
        'connect',
        { transport: 'telnet', host },
        AbortSignal.timeout(5000),
      );
    const open = () => manager.views(id).map((view: { id: string }) => view.id);
    assert.deepEqual(open(), ['t1', 't2']);

    // The person asks for it
    runtime.store.append(
      id,
      Array.from({ length: 10 }, (_, n) => ({
        id: `older-${n}`,
        role: n % 2 ? ('assistant' as const) : ('user' as const),
        content: `older message ${n}`,
      })),
    );
    await app.command('compact', '');
    assert.equal(runtime.compaction?.status, 'succeeded');
    assert.equal(runtime.compaction?.trigger, 'tool');
    assert.deepEqual(open(), ['t1', 't2']);
    assert.equal(ui.terminalManager, manager);

    // The next turn needs the room and takes it, then types to the second device
    runtime.setMode('auto');
    runtime.store.append(
      id,
      Array.from({ length: 8 }, (_, n) => ({
        id: `heavy-${n}`,
        role: n % 2 ? ('assistant' as const) : ('user' as const),
        content: `heavy message ${n}`,
      })),
    );
    await runtime.harness.run('go on');
    assert.deepEqual(
      runtime.compactionHistory().map((one) => `${one.status}/${one.trigger}`),
      ['succeeded/tool', 'succeeded/auto'],
    );
    assert.equal(app.runtime!.session.id, id);
    assert.equal(ui.terminalManager, manager);
    assert.deepEqual(open(), ['t1', 't2']);
    assert.equal(cut, 0);
    const sent = model.requests
      .flatMap((request) => request.messages)
      .findLast((message) => message.tool_call_id === 'send');
    assert.match(String(sent?.content), /t2 · /);
    assert.match(String(sent?.content), /ok/);
    assert.equal(typed.join(''), 'printf ok\r');
  },
);
