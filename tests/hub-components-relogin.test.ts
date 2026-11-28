// The terminal's re-login (SessionApp asks for the password of a Hub whose sign-in ended) and the components a Hub hosts:
// signing in again is one step, and the components follow it, also one the Hub lists since. A stand-in Hub on loopback
// (hub-components-stub.ts).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HUB_SERVER } from '../src/hub_connection.js';
import { keptFor } from '../src/mcp_auth.js';
import { AgentRuntime } from '../src/runtime.js';
import { submitAnswer } from '../src/secret_prompt.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { cleanup, scratch, until } from './helpers.js';
import { hubStub } from './hub-components-stub.js';

const BED = { id: 'bed-manager', title: 'Test environments' };

test('signing in again at the terminal brings the components along: the one the Hub lists since is added, and all of them have the new token', async (t) => {
  const hub = await hubStub(t);
  hub.accounts.set('alice', 'first-password-never-saved');
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  // A person connected the Hub earlier, which hosted nothing then
  let sessionId = '';
  {
    const settings = trustFolder(defaultSettings(), workspace);
    settings.default_mode = 'auto';
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);
    const answers = ['alice', 'first-password-never-saved'];
    const runtime = new AgentRuntime({
      home,
      workspace,
      settings,
      model: new ScriptedModel([
        { message: { id: 's1', role: 'assistant', content: 'earlier turn' } },
      ]),
      secret: async (request) => {
        await submitAnswer(home, request.id, answers.shift()!);
      },
    });
    await runtime.initialize();
    await runtime.extensions
      .commands()
      .get('hub')!
      .handler(`login ${hub.address}`, {
        workspace,
        toast: () => {},
        append: () => {},
        sendUserMessage: () => {},
      });
    await runtime.harness.run('earlier prompt');
    sessionId = runtime.session.id;
    await runtime.close();
  }
  assert.deepEqual(Object.keys(loadSettings(home).mcpServers), [HUB_SERVER]);

  // The Hub is upgraded and now hosts a component, and the person's password was changed: the sign-in ended
  hub.listed = [BED];
  hub.accounts.set('alice', 'second-password-never-saved');
  hub.valid.clear();
  const app = new SessionApp(workspace, home, loadSettings(home));
  const ui = app as unknown as {
    screen: { render: () => void };
    handle: (event: { type: 'key'; key: string; char: string }) => void;
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: NodeJS.Timeout;
    input: { close: () => void };
    views: Map<unknown, { interactions: { close: () => void } }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings: loadSettings(home),
    session: sessionId,
    model: new ScriptedModel([]),
    headless: false,
    integrations: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await app.runtime?.close();
  });

  // The Hub asks for the password only; the person types it
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog?.title, 'secret');
  assert.match(app.state.dialog?.body ?? '', /alice/);
  for (const ch of 'second-password-never-saved')
    ui.handle({ type: 'key', key: ch, char: ch });
  await delay(10);
  ui.handle({ type: 'key', key: 'enter', char: '' });

  // One sign-in later the component is there and connected, with no word from the person
  await until(
    () =>
      !app.state.dialog &&
      Boolean(app.runtime?.mcp.isConnected('Hub-bed-manager')) &&
      Boolean(app.runtime?.mcp.isConnected(HUB_SERVER)) &&
      Boolean(
        app.runtime?.harness.tools.some(
          (tool) => tool.name === 'mcp__Hub-bed-manager__bed_list',
        ),
      ),
    { label: () => app.runtime?.mcp.describe() ?? 'a runtime' },
  );
  assert.deepEqual(Object.keys(loadSettings(home).mcpServers), [
    HUB_SERVER,
    'Hub-bed-manager',
  ]);
  assert.equal(
    loadSettings(home).mcpServers['Hub-bed-manager']!.url,
    hub.componentUrl('bed-manager'),
  );
  assert.equal(app.runtime?.session.id, sessionId);
  const token = keptFor(home, hub.mcpUrl).tokens?.access_token;
  assert.ok(token);
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
  // The component was never reached with the token that ended: every request of it carried the new one
  const sent = hub.requests.filter((request) =>
    request.path.startsWith('/components/'),
  );
  assert.ok(sent.length > 0);
  assert.ok(
    sent.every((request) => request.authorization === `Bearer ${token}`),
  );
  assert.ok(
    app.runtime?.harness.tools.some(
      (tool) => tool.name === 'mcp__Hub-bed-manager__bed_list',
    ),
  );
  // No sign-in page: this was a sign-in with the person's user name and password
  assert.equal(hub.authorizations.length, 0);
});
