import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { once } from 'node:events';
import { join } from 'node:path';
import { cleanup, scratch, until } from './helpers.js';
import { AuthorizedServer } from './fixtures/knowledge-sync/authorized-server.js';
import type { ExtensionAPI, McpServerState } from '../src/extensions.js';
import { register as registerHubExtension } from '../src/extensions/hub/extension.js';
import { findHub, HUB_SERVER } from '../src/hub_connection.js';
import { mcpSyncHttp } from '../src/knowledge/connection.js';
import { installPack, resolveServer } from '../src/local_skills.js';
import { McpAuthProvider } from '../src/mcp_auth.js';
import {
  backgroundMcpConnection,
  buildMcpConnections,
  McpManager,
  mcpToolName,
} from '../src/mcp_loader.js';
import { discoverServer } from '../src/server_resolution.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
  type CircleSettings,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  certificateSha256Base64,
  formatCertificatePrompt,
  isCertificateTrusted,
  normalizeTlsHost,
  tlsAwareFetch,
  trustCertificate,
  trustedCertificatesPath,
  untrustedCertificateOf,
} from '../src/tls_trust.js';
import { SessionApp } from '../src/tui/session_app.js';

const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' });
const skip =
  OPENSSL.status === 0 ? false : 'openssl is not on PATH to make a test cert';

const shaHex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

function makeSelfSignedCert(dir: string, cn: string) {
  const keyPath = join(dir, `${cn.replace(/[^A-Za-z0-9_-]/g, '_')}-key.pem`);
  const certPath = join(dir, `${cn.replace(/[^A-Za-z0-9_-]/g, '_')}-cert.pem`);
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

function demoPack(token: string) {
  const files: Record<string, string> = {
    'SKILL.md': '# 合成\n',
    'tools/echo.ts': 'console.log("synthetic-ok");\n',
  };
  const entries = Object.entries(files)
    .map(([path, content]) => ({
      path,
      sha256: shaHex(content),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 'pack@1',
      id: 'demo-tools',
      version: '1.0.0',
      kind: 'workflow',
      title: '合成',
      description: '合成',
      files: entries,
    }),
  );
  return {
    ref: 'demo-tools@1.0.0',
    digest: shaHex(manifest),
    manifest,
    files,
    token,
  };
}

test(
  'trusted certificates enforce private-host persistence rules and detect leaf cert rotation',
  { skip },
  async (t) => {
    const root = scratch(t, 'circle-tls-trust-');
    const homeSession = join(root, 'home-session');
    const homePersist = join(root, 'home-persist');
    const certsDir = join(root, 'certs');
    await mkdir(certsDir, { recursive: true });
    const cert1 = makeSelfSignedCert(certsDir, '127.0.0.1-first');
    const cert2 = makeSelfSignedCert(certsDir, '127.0.0.1-rotated');

    const peer = new AuthorizedServer(join(root, 'peer'));
    const server = createHttpsServer(
      { key: cert1.key, cert: cert1.cert },
      (req, res) => peer.server.emit('request', req, res),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanup(t, async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await peer.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const origin = `https://127.0.0.1:${addr.port}`;
    const host = `127.0.0.1:${addr.port}`;
    peer.origin = origin;
    peer.peer.origin = origin;

    // 1. Untrusted self-signed cert fails cleanly with structured challenge.
    let err1: unknown;
    try {
      await findHub(host, tlsAwareFetch({ home: homeSession }));
    } catch (error) {
      err1 = error;
    }
    const challenge1 = untrustedCertificateOf(err1);
    assert.ok(challenge1, 'expected UntrustedCertificateError');
    assert.equal(challenge1.host, host);
    assert.equal(challenge1.fingerprint, cert1.fingerprint);
    assert.equal(challenge1.privateHost, true);

    // 2. Non-permanent trust works in session without writing trusted-certificates.json.
    const onceResult = trustCertificate(
      homeSession,
      challenge1.host,
      challenge1.fingerprint,
      false,
    );
    assert.equal(onceResult.persisted, false);
    assert.equal(existsSync(trustedCertificatesPath(homeSession)), false);
    assert.equal(
      await findHub(host, tlsAwareFetch({ home: homeSession })),
      `${origin}/mcp`,
    );

    // 3. Permanent trust on a non-private host refuses disk persistence.
    const publicResult = trustCertificate(
      homeSession,
      'example.com:8443',
      cert1.fingerprint,
      true,
    );
    assert.equal(publicResult.persisted, false);
    assert.equal(existsSync(trustedCertificatesPath(homeSession)), false);

    // 4. Permanent trust on a private host writes 0600 file inside 0700 home.
    const persistResult = trustCertificate(
      homePersist,
      challenge1.host,
      challenge1.fingerprint,
      true,
    );
    assert.equal(persistResult.persisted, true);
    const trustPath = trustedCertificatesPath(homePersist);
    assert.equal(existsSync(trustPath), true);
    if (process.platform !== 'win32')
      assert.equal(statSync(trustPath).mode & 0o777, 0o600);
    assert.equal(
      isCertificateTrusted(
        homePersist,
        normalizeTlsHost(origin),
        cert1.fingerprint,
      ),
      true,
    );

    // 5. Rotating the leaf cert on the same host triggers a new pinning challenge.
    server.setSecureContext({ key: cert2.key, cert: cert2.cert });
    let err2: unknown;
    try {
      await findHub(host, tlsAwareFetch({ home: homePersist }));
    } catch (error) {
      err2 = error;
    }
    const challenge2 = untrustedCertificateOf(err2);
    assert.ok(
      challenge2,
      'expected rotated leaf certificate to challenge again',
    );
    assert.equal(challenge2.fingerprint, cert2.fingerprint);
    assert.notEqual(challenge2.fingerprint, cert1.fingerprint);
  },
);

test(
  'single confirmation in /hub enables MCP tools, /local-tools install, and knowledge sync over self-signed HTTPS without restart',
  { skip },
  async (t) => {
    const root = scratch(t, 'circle-tls-e2e-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const skillsRoot = join(root, 'skills');
    const certsDir = join(root, 'certs');
    await Promise.all([
      mkdir(join(workspace, '.git'), { recursive: true }),
      mkdir(skillsRoot, { recursive: true }),
      mkdir(certsDir, { recursive: true }),
    ]);
    const certInfo = makeSelfSignedCert(certsDir, '127.0.0.1-hub');
    const TOKEN = 'synthetic-direct-hub-bearer';
    const pack = demoPack(TOKEN);

    const peer = new AuthorizedServer(join(root, 'peer'));
    peer.token = TOKEN;
    peer.peer.token = TOKEN;
    const server = createHttpsServer(
      { key: certInfo.key, cert: certInfo.cert },
      (req, res) => {
        const url = new URL(req.url ?? '/', 'https://127.0.0.1');
        if (url.pathname.startsWith('/local-tools/')) {
          if (req.headers.authorization !== `Bearer ${TOKEN}`) {
            res.writeHead(401).end('unauthorized');
            return;
          }
          const rest = url.pathname.slice('/local-tools/'.length);
          if (rest === pack.ref) {
            res
              .writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': pack.manifest.length,
              })
              .end(pack.manifest);
            return;
          }
          if (rest.startsWith(`${pack.ref}/`)) {
            const fileBytes = pack.files[rest.slice(pack.ref.length + 1)];
            if (fileBytes !== undefined) {
              res
                .writeHead(200, {
                  'content-type': 'application/octet-stream',
                  'content-length': Buffer.byteLength(fileBytes),
                })
                .end(fileBytes);
              return;
            }
          }
          res.writeHead(404).end('not found');
          return;
        }
        peer.server.emit('request', req, res);
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const host = `127.0.0.1:${addr.port}`;
    const origin = `https://${host}`;
    peer.origin = origin;
    peer.peer.origin = origin;

    let settings: CircleSettings = trustFolder(defaultSettings(), workspace);
    const mcp = new McpManager(workspace, undefined, undefined, { home });
    cleanup(t, async () => {
      await mcp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await peer.close();
    });

    const controller = new AbortController();
    const commands = new Map<
      string,
      (
        args: string,
        context: {
          append(line: string): void;
          confirmCertificate?(challenge: {
            host: string;
            fingerprint: string;
            privateHost: boolean;
          }): Promise<'once' | 'always' | 'reject'>;
        },
      ) => Promise<void>
    >();
    const api = {
      signal: controller.signal,
      tlsFetch: tlsAwareFetch({ home }),
      registerCommand(name: string, _desc: string, handler: any) {
        commands.set(name, handler);
      },
      async saveMcpServer(
        name: string,
        update: (current: CircleSettings) => unknown,
      ): Promise<McpServerState> {
        const entry = update(settings) as Record<string, unknown>;
        settings = {
          ...settings,
          mcpServers: {
            ...settings.mcpServers,
            [name]: {
              ...entry,
              headers: { Authorization: `Bearer ${TOKEN}` },
            } as CircleSettings['mcpServers'][string],
          },
        };
        await mcp.load(settings.mcpServers, new Set(), controller.signal);
        const st = mcp.status.find((item) => item.name === name);
        const tools = st?.tools.length ?? 0;
        if (st?.error) return { name, state: 'failed', tools, error: st.error };
        return { name, state: 'connected', tools };
      },
    } as unknown as ExtensionAPI;

    registerHubExtension(api);
    const hubHandler = commands.get('hub');
    assert.ok(hubHandler);

    const outputLines: string[] = [];
    let promptCount = 0;
    await hubHandler(host, {
      append(line) {
        outputLines.push(line);
      },
      async confirmCertificate(challenge) {
        promptCount += 1;
        assert.equal(challenge.host, host);
        assert.equal(challenge.fingerprint, certInfo.fingerprint);
        assert.equal(challenge.privateHost, true);
        trustCertificate(home, challenge.host, challenge.fingerprint, true);
        return 'always';
      },
    });
    assert.equal(promptCount, 1);
    assert.match(outputLines.join('\n'), /Hub connected:/);

    // 1. MCP tools are connected and callable immediately without restart.
    const getNodesName = mcpToolName(HUB_SERVER, 'get_nodes');
    const getNodesTool = mcp.tools.find((tool) => tool.name === getNodesName);
    assert.ok(getNodesTool, `expected ${getNodesName} tool after /hub connect`);
    const mcpAnswer = await getNodesTool.run({ memory: 'hello' }, {
      signal: controller.signal,
    } as any);
    assert.ok(typeof mcpAnswer === 'string' && mcpAnswer.length > 0);

    // 2. /local-tools discovery + pack install works immediately over the same trusted HTTPS cert.
    const fetcher = tlsAwareFetch({ home });
    const resolved = await resolveServer(settings, {}, HUB_SERVER, {
      home,
      signal: controller.signal,
    });
    assert.ok(
      !('problem' in resolved),
      'problem' in resolved ? resolved.problem : '',
    );
    const discovery = await discoverServer(resolved.url, {
      signal: controller.signal,
      fetcher,
    });
    const installed = await installPack({
      url: resolved.url,
      token: resolved.token,
      toolsBase: discovery.localToolsBase,
      ref: pack.ref,
      digest: pack.digest,
      root: skillsRoot,
      home,
      fetcher,
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.pack, 'demo-tools');

    // 3. Knowledge sync HTTP transport resolves discovery and calls /api/sync/v1/state with zero restart.
    const conn = buildMcpConnections(settings.mcpServers).connections.find(
      (c) => c.name === HUB_SERVER,
    )!;
    const port = backgroundMcpConnection(home, conn, () => ({}));
    const syncHttp = mcpSyncHttp(port, home);
    const syncDiscovery = await syncHttp.resolve(controller.signal);
    assert.equal(syncDiscovery.syncBase, `${origin}/api/sync/v1`);
    const syncState = await syncHttp.request<{ mode: string }>('state', {
      signal: controller.signal,
    });
    assert.equal(syncState.mode, 'hub');
  },
);

test(
  'formatCertificatePrompt renders colon-hex SHA-256 fingerprint matching Hub display rather than base64 key',
  { skip },
  async (t) => {
    const root = scratch(t, 'circle-tls-prompt-format-');
    const certsDir = join(root, 'certs');
    await mkdir(certsDir, { recursive: true });
    const certInfo = makeSelfSignedCert(certsDir, '127.0.0.1-prompt');
    const expectedHex = new X509Certificate(certInfo.cert).fingerprint256;
    const prompt = formatCertificatePrompt({
      url: 'https://192.0.2.20:7420/',
      host: '192.0.2.20:7420',
      fingerprint: certInfo.fingerprint,
      fingerprint256: expectedHex,
      subject: 'CN=192.0.2.20-prompt',
      issuer: 'CN=192.0.2.20-prompt',
      validTo: 'Jan  1 00:00:00 2030 GMT',
      privateHost: true,
      reason: 'self-signed certificate',
    });
    assert.ok(
      prompt.includes(expectedHex),
      `expected hex in prompt: ${prompt}`,
    );
    assert.equal(prompt.includes(certInfo.fingerprint), false);
  },
);

test(
  '/hub over untrusted HTTPS prompts once with hex SHA-256 fingerprint before any credential, skips repeat on same cert, and re-prompts on cert rotation',
  { skip },
  async (t) => {
    const root = scratch(t, 'circle-tls-session-app-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const certsDir = join(root, 'certs');
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(join(workspace, '.git'), { recursive: true }),
      mkdir(certsDir, { recursive: true }),
    ]);
    const cert1 = makeSelfSignedCert(certsDir, '127.0.0.1-one');
    const cert2 = makeSelfSignedCert(certsDir, '127.0.0.1-two');
    const cert1Hex = new X509Certificate(cert1.cert).fingerprint256;
    const cert2Hex = new X509Certificate(cert2.cert).fingerprint256;
    const TOKEN = 'synthetic-session-app-tls-token';

    const peer = new AuthorizedServer(join(root, 'peer'));
    peer.token = TOKEN;
    peer.peer.token = TOKEN;
    const seenRequests: { path: string; auth?: string }[] = [];
    const server = createHttpsServer(
      { key: cert1.key, cert: cert1.cert },
      (req, res) => {
        const url = new URL(req.url ?? '/', 'https://127.0.0.1');
        seenRequests.push({
          path: url.pathname,
          ...(req.headers.authorization
            ? { auth: String(req.headers.authorization) }
            : {}),
        });
        peer.server.emit('request', req, res);
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const origin = `https://127.0.0.1:${addr.port}`;
    peer.origin = origin;
    peer.peer.origin = origin;

    const settings = trustFolder(defaultSettings(), workspace);
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);
    new McpAuthProvider(home, `${origin}/mcp`, 0).saveTokens({
      access_token: TOKEN,
      token_type: 'Bearer',
    });

    const app = new SessionApp(workspace, home, settings);
    const ui = app as unknown as {
      screen: { render: () => void };
      off?: () => void;
      offSignals?: () => void;
      flashTimer?: ReturnType<typeof setTimeout>;
      input: { close: () => void };
      views: Map<unknown, { interactions: { close: () => void } }>;
      handle: (ev: { type: string; key: string; char: string }) => void;
    };
    ui.screen.render = () => {};
    await app.attach({
      workspace,
      home,
      settings,
      model: new ScriptedModel([]),
      headless: false,
      integrations: true,
      openUrl: async () => {},
    });
    cleanup(t, async () => {
      ui.off?.();
      ui.offSignals?.();
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
      for (const view of ui.views.values()) view.interactions.close();
      await app.runtime?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await peer.close();
    });

    const credentialOrMcp = (since: number) =>
      seenRequests
        .slice(since)
        .filter((r) => Boolean(r.auth) || r.path.startsWith('/mcp'));

    // 1. Declining untrusted cert sends zero credentials and shows hex fingerprint in prompt & notice.
    const pendingReject = app.submit(`/hub ${origin}`);
    await until(() => app.state.dialog?.title === 'certificate');
    assert.equal(credentialOrMcp(0).length, 0);
    assert.ok(app.state.dialog?.body.includes(cert1Hex));
    assert.equal(app.state.dialog?.body.includes(cert1.fingerprint), false);
    assert.equal(app.state.dialog?.options.includes('allow once'), true);
    ui.handle({ type: 'key', key: 'escape', char: '' });
    await pendingReject;
    assert.equal(credentialOrMcp(0).length, 0);
    assert.equal(loadSettings(home).mcpServers?.Hub, undefined);
    assert.ok((app.state.notices.at(-1) ?? '').includes(cert1Hex));

    // 2. Confirming cert once connects Hub immediately; repeating /hub on same cert asks no card.
    const pendingConfirm = app.submit(`/hub ${origin}`);
    await until(() => app.state.dialog?.title === 'certificate');
    assert.equal(credentialOrMcp(0).length, 0);
    ui.handle({ type: 'key', key: 'enter', char: '' });
    await pendingConfirm;
    await until(() => Boolean(app.runtime?.mcp.isConnected(HUB_SERVER)));
    assert.ok(credentialOrMcp(0).length > 0);

    const markSame = seenRequests.length;
    await app.submit(`/hub ${origin}`);
    assert.equal(app.state.dialog, undefined);
    assert.equal(app.runtime?.mcp.isConnected(HUB_SERVER), true);
    assert.ok(seenRequests.length > markSame);

    // 3. Rotating server cert sends 0 credentials on /mcp reconnect, and /hub prompts for new cert2 only.
    server.setSecureContext({ key: cert2.key, cert: cert2.cert });
    server.closeAllConnections();
    const markRotate = seenRequests.length;
    await app.submit(`/mcp reconnect ${HUB_SERVER}`);
    assert.deepEqual(credentialOrMcp(markRotate), []);

    const pendingNewReject = app.submit(`/hub ${origin}`);
    const currentDialog = () => app.state.dialog;
    await until(() => currentDialog()?.title === 'certificate');
    assert.ok(currentDialog()?.body.includes(cert2Hex));
    assert.equal(currentDialog()?.body.includes(cert1Hex), false);
    assert.deepEqual(credentialOrMcp(markRotate), []);
    ui.handle({ type: 'key', key: 'escape', char: '' });
    await pendingNewReject;
    assert.deepEqual(credentialOrMcp(markRotate), []);

    const pendingNewConfirm = app.submit(`/hub ${origin}`);
    await until(() => currentDialog()?.title === 'certificate');
    ui.handle({ type: 'key', key: 'enter', char: '' });
    await pendingNewConfirm;
    await until(
      () =>
        credentialOrMcp(markRotate).length > 0 &&
        Boolean(app.runtime?.mcp.isConnected(HUB_SERVER)),
    );
  },
);
