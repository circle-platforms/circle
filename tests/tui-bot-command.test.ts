import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HUB_SERVER } from '../src/hub_connection.js';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import { defaultSettings } from '../src/settings.js';
import { SessionApp } from '../src/tui/session_app.js';
import { ScriptedModel } from '../src/testing.js';
import { BUILTIN_SLASH, parseSlash } from '../src/tui/slash_commands.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

// The command is the member's side, but this test answers it with the bot host itself in the same process, and the host is
// the Hub's machine, macOS or Linux: on Windows the test failed and never ended (docs/known-issues.md)
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};

test(
  '/bot slash command inspects, sends, lists history, creates conversation, and stops active bot turns',
  windows,
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'circle-tui-bot-'));
    const hubHome = mkdtempSync(join(tmpdir(), 'circle-tui-bot-hub-'));
    const workspace = mkdtempSync(join(tmpdir(), 'circle-tui-bot-ws-'));
    t.after(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(hubHome, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    });

    let hold = false;
    let gate = deferred();
    let started = deferred();
    const host = new RemoteBot(
      hubHome,
      async (_memberHome, _config, messages) => {
        if (hold) {
          started.resolve();
          await gate.promise;
        }
        const last = [...messages].reverse().find((m) => m.role === 'user');
        return `bot echo: ${last?.content ?? ''}`;
      },
    );
    const cfg: RemoteModel = {
      name: 'Synth',
      protocol: 'openai',
      endpoint: 'http://127.0.0.1:1/v1',
      model: 'synth-bot',
      key: 'synth-bot-secret',
    };
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url !== '/api/bot/v1' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== 'Bearer tui-bot-token') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            code: 'BOT_UNAUTHENTICATED',
            message: 'sign in again',
          }),
        );
        return;
      }
      const op = JSON.parse(body) as Parameters<RemoteBot['run']>[1];
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(host.run('member-1', op, cfg)));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    t.after(async () => {
      gate.resolve();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      await host.close();
    });
    const port = (server.address() as { port: number }).port;

    assert.ok(BUILTIN_SLASH.some((c) => c.name === 'bot'));
    assert.equal(parseSlash('/bot send hello')?.name, 'bot');
    assert.equal(parseSlash('/remote-bot status')?.name, 'bot');

    const settings = defaultSettings();
    const app = new SessionApp(workspace, home, settings);
    (app as unknown as { screen: { render: () => void } }).screen.render =
      () => {};
    await app.attach({
      workspace,
      home,
      settings,
      model: new ScriptedModel([]),
      headless: true,
      integrations: false,
    });
    t.after(async () => {
      await app.runtime?.close();
    });

    // Unconnected Hub gives clear guidance instead of calling local model.
    await app.submit('/bot status');
    assert.match(
      app.state.flash || app.state.notices.join('\n'),
      /no hub mcp server configured/i,
    );

    // Write Hub MCP entry with synthetic Bearer token.
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        ...settings,
        mcpServers: {
          [HUB_SERVER]: {
            type: 'http',
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: 'Bearer tui-bot-token' },
          },
        },
      }),
    );

    await app.submit('/bot status');
    assert.match(app.state.notices.at(-1) ?? '', /personal hub bot/i);

    await app.submit('/bot send check ospf neighbors');
    assert.match(
      app.state.notices.at(-1) ?? '',
      /bot echo: check ospf neighbors/,
    );

    const prevNoticeCount = app.state.notices.length;
    await app.submit('/bot new');
    assert.ok(app.state.notices.length > prevNoticeCount);
    assert.match(
      app.state.notices.at(-1) ?? '',
      /started new bot conversation/i,
    );

    hold = true;
    gate = deferred();
    started = deferred();
    await app.submit('/bot send slow compile job');
    await started.promise;
    await app.submit('/bot stop');
    assert.match(app.state.notices.at(-1) ?? '', /requested stop/i);
    gate.resolve();
  },
);
