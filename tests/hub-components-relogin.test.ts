// The terminal's re-login (SessionApp asks for the password of a Hub whose sign-in ended) and the components a Hub hosts:
// signing in again is one step, and the components follow it, also one the Hub lists since. A stand-in Hub on loopback
// (hub-components-stub.ts).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { addHub, HUB_SERVER } from '../src/hub_connection.js';
import { keptFor, savePluginLoginTokens } from '../src/mcp_auth.js';
import { AgentRuntime } from '../src/runtime.js';
import { submitAnswer } from '../src/secret_prompt.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { certificateSha256Base64, trustCertificate } from '../src/tls_trust.js';
import { SessionApp } from '../src/tui/session_app.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';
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
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings,
        model: new ScriptedModel([
          { message: { id: 's1', role: 'assistant', content: 'earlier turn' } },
        ]),
        secret: async (request) => {
          await submitAnswer(home, request.id, answers.shift()!);
        },
      }),
    );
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

const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' });
const skip =
  OPENSSL.status === 0 ? false : 'openssl is not on PATH to make a test cert';

/** A certificate that signs itself, as a Hub on an internal address has one. */
function selfSigned(dir: string) {
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, 'hub-key.pem');
  const certPath = join(dir, 'hub-cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1/O=Circle Synthetic Test',
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath, 'utf8');
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert,
    fingerprint: certificateSha256Base64(new X509Certificate(cert).raw),
  };
}

test(
  'signing in again at the terminal reaches a Hub whose certificate the person trusted by its fingerprint',
  { skip },
  async (t) => {
    const root = scratch(t);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const certificate = selfSigned(join(root, 'certs'));
    const hub = await hubStub(t, {
      tls: { key: certificate.key, cert: certificate.cert },
    });
    hub.accounts.set('alice', 'the-password-never-saved');

    // The person trusted the Hub's certificate once, and signed in with his password; the Hub no longer takes that token
    trustCertificate(home, hub.address, certificate.fingerprint, true);
    savePluginLoginTokens(home, hub.mcpUrl, {
      token: 'token-the-hub-forgot',
      username: 'alice',
    });
    const settings = trustFolder(defaultSettings(), workspace);
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    addHub(settings, hub.mcpUrl);
    saveSettings(settings, home);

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

    // The Hub refused the token: the person is asked for the password, and types it
    await until(() => Boolean(app.state.dialog), {
      label: () => app.runtime?.mcp.describe() ?? 'a runtime',
    });
    assert.equal(app.state.dialog?.title, 'secret');
    assert.match(app.state.dialog?.body ?? '', /alice/);
    for (const ch of 'the-password-never-saved')
      ui.handle({ type: 'key', key: ch, char: ch });
    await delay(10);
    ui.handle({ type: 'key', key: 'enter', char: '' });

    // The sign-in went through the certificate he trusted: the Hub took the password and the conversation is connected again
    await until(() =>
      app.state.notices.some((line) =>
        /^Hub (reconnected|re-login failed)/.test(line),
      ),
    );
    assert.ok(
      app.state.notices.includes(
        'Hub reconnected as alice. Session preserved.',
      ),
      app.state.notices.join('\n'),
    );
    await until(() => Boolean(app.runtime?.mcp.isConnected(HUB_SERVER)), {
      label: () => app.runtime?.mcp.describe() ?? 'a runtime',
    });
    assert.equal(hub.authorizations.length, 0);
  },
);
