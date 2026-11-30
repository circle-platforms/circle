import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeController } from '../src/runtime-controller.ts';
import type { RuntimeUpdate } from '../src/runtime-protocol.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import { AuthorizedServer } from '../../../tests/fixtures/knowledge-sync/authorized-server.ts';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import {
  certificateSha256Base64,
  trustedCertificatesPath,
} from '../../../src/tls_trust.ts';
import { VERSION } from '../../../src/version.ts';

const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' });
const skip =
  OPENSSL.status === 0 ? false : 'openssl is not on PATH to make a test cert';

function makeSelfSignedCert(dir: string, cn: string) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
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
      `/CN=${cn}/O=Circle Synthetic Test`,
    ],
    { stdio: 'ignore' },
  );
  const key = readFileSync(keyPath, 'utf8');
  const cert = readFileSync(certPath, 'utf8');
  const der = new X509Certificate(cert).raw;
  return {
    key,
    cert,
    fingerprint: certificateSha256Base64(der),
  };
}

async function startHttpsHub(root: string, certDir: string, cn = '127.0.0.1') {
  const certInfo = makeSelfSignedCert(certDir, cn);
  const peer = new AuthorizedServer(join(root, 'peer'));
  peer.device = true;
  const botCalls: { headers: Record<string, unknown>; body: unknown }[] = [];
  const server = createHttpsServer(
    { key: certInfo.key, cert: certInfo.cert },
    (req, res) => {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      if (url.pathname === '/api/bot/v1' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          if (req.headers.authorization !== `Bearer ${peer.token}`) {
            res
              .writeHead(401, { 'content-type': 'application/json' })
              .end(JSON.stringify({ code: 'BOT_UNAUTHENTICATED' }));
            return;
          }
          if (req.headers['bot-client-version'] !== VERSION) {
            res
              .writeHead(400, { 'content-type': 'application/json' })
              .end(JSON.stringify({ code: 'BOT_VERSION_INVALID' }));
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          botCalls.push({ headers: { ...req.headers }, body });
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ id: 'synthetic-bot', active: null }));
        });
        return;
      }
      peer.server.emit('request', req, res);
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  peer.origin = `https://127.0.0.1:${addr.port}`;
  peer.peer.origin = peer.origin;
  return {
    port: addr.port,
    origin: peer.origin,
    host: `127.0.0.1:${addr.port}`,
    certInfo,
    peer,
    botCalls,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await peer.close();
    },
  };
}

async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test(
  'confirming a self-signed internal Hub TLS certificate once connects Hub MCP and remote bot immediately without restart',
  { skip },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'circle-desktop-hub-tls-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const certDir = join(root, 'certs');
    await Promise.all([
      mkdir(join(workspace, '.git'), { recursive: true }),
      mkdir(certDir, { recursive: true }),
    ]);
    const hub = await startHttpsHub(root, certDir);
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    const updates: RuntimeUpdate[] = [];
    const controller = new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: new ScriptedModel([]),
      emit: (update) => updates.push(update),
      openUrl: () => {},
    });
    t.after(async () => {
      await controller.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });
    await controller.initialize();
    const call = (name: string, payload: Record<string, unknown> = {}) =>
      controller.dispatch({
        id: randomUUID(),
        name,
        payload,
        sessionId: controller.snapshot().activeSessionId,
      });

    // Step 1: hub-connect without prior cert trust returns UNTRUSTED_CERTIFICATE with SHA-256 fingerprint.
    const denied = await call('hub-connect', { address: hub.host });
    assert.equal(denied.ok, false);
    assert.equal(denied.errorCode, 'UNTRUSTED_CERTIFICATE');
    assert.equal(denied.errorCertificate?.host, hub.host);
    assert.equal(
      denied.errorCertificate?.fingerprint,
      hub.certInfo.fingerprint,
    );
    assert.equal(denied.errorCertificate?.privateHost, true);
    assert.deepEqual(loadSettings(home).mcpServers, {});

    // Step 2: Confirm trust permanently (privateHost: true) and connect right away in the same runtime.
    const trust = await call('trust-certificate', {
      host: hub.host,
      fingerprint: hub.certInfo.fingerprint,
      permanent: true,
      reload: false,
    });
    assert.equal(trust.ok, true, trust.error);
    assert.deepEqual(trust.data, {
      host: hub.host,
      fingerprint: hub.certInfo.fingerprint,
      persisted: true,
    });
    const trustPath = trustedCertificatesPath(home);
    assert.equal(existsSync(trustPath), true);
    if (process.platform !== 'win32')
      assert.equal(statSync(trustPath).mode & 0o777, 0o600);

    hub.peer.deviceApproved = true;
    const connected = await call('hub-connect', { address: hub.host });
    assert.equal(connected.ok, true, connected.error);
    assert.deepEqual(connected.data, { endpoint: hub.origin + '/mcp' });

    const row = (u: RuntimeUpdate) =>
      u.snapshot.mcp.find((item) => item.name === 'Hub');
    await waitFor(
      () => updates.some((u) => row(u)?.status === 'connected'),
      'Hub MCP connected over self-signed HTTPS',
    );
    const liveRow = row(updates.at(-1)!)!;
    assert.equal(liveRow.certificate, undefined);
    assert.ok(liveRow.tools.length > 0);

    // Step 3: remote-bot immediately uses the same trusted HTTPS certificate with zero restart.
    const bot = await call('remote-bot', { action: 'discover' });
    assert.equal(bot.ok, true, bot.error);
    assert.equal(hub.botCalls.length, 1);
    assert.deepEqual(
      (hub.botCalls[0]!.body as { action: string }).action,
      'discover',
    );
  },
);

test(
  'one-time trust on an existing Hub MCP connection with certificate challenge reconnects without disk persistence',
  { skip },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'circle-desktop-hub-tls-once-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const certDir = join(root, 'certs');
    await Promise.all([
      mkdir(join(workspace, '.git'), { recursive: true }),
      mkdir(certDir, { recursive: true }),
    ]);
    const hub = await startHttpsHub(root, certDir);
    hub.peer.token = 'synthetic-direct-bearer-token';
    hub.peer.peer.token = 'synthetic-direct-bearer-token';
    const settings = trustFolder(defaultSettings(), workspace);
    settings.mcpServers = {
      Hub: {
        type: 'http',
        url: hub.origin + '/mcp',
        enabled: true,
        headers: { Authorization: 'Bearer synthetic-direct-bearer-token' },
      },
    };
    saveSettings(settings, home);
    const updates: RuntimeUpdate[] = [];
    const controller = new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: new ScriptedModel([]),
      emit: (update) => updates.push(update),
      openUrl: () => {},
    });
    t.after(async () => {
      await controller.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });
    await controller.initialize();
    const row = (u: RuntimeUpdate) =>
      u.snapshot.mcp.find((item) => item.name === 'Hub');
    await waitFor(
      () => updates.some((u) => !!row(u)?.certificate),
      'Hub snapshot surfaces untrusted certificate challenge',
    );
    const challenged = row(updates.at(-1)!)!;
    assert.equal(challenged.status, 'error');
    assert.equal(challenged.certificate?.fingerprint, hub.certInfo.fingerprint);

    const trust = await controller.dispatch({
      id: randomUUID(),
      name: 'trust-certificate',
      payload: {
        host: challenged.certificate!.host,
        fingerprint: challenged.certificate!.fingerprint,
        permanent: false,
        server: 'Hub',
      },
      sessionId: controller.snapshot().activeSessionId,
    });
    assert.equal(trust.ok, true, trust.error);
    assert.deepEqual(trust.data, {
      host: hub.host,
      fingerprint: hub.certInfo.fingerprint,
      persisted: false,
    });
    assert.equal(existsSync(trustedCertificatesPath(home)), false);

    await waitFor(
      () => updates.some((u) => row(u)?.status === 'connected'),
      'Hub reconnects immediately after session-only trust',
    );
    const bot = await controller.dispatch({
      id: randomUUID(),
      name: 'remote-bot',
      payload: { action: 'discover' },
      sessionId: controller.snapshot().activeSessionId,
    });
    assert.equal(bot.ok, true, bot.error);
    assert.equal(hub.botCalls.length, 1);
  },
);
