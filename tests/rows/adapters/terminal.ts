// The terminal interface at work, for rows whose input is what a person types: the real session, runtime and MCP
// manager over servers on loopback, and what stands on the screen and in the conversation afterwards.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripAnsi } from '../../../src/ink/string_width.js';
import { installPack } from '../../../src/local_skills.js';
import { savePluginLoginTokens } from '../../../src/mcp_auth.js';
import { Sandbox } from '../../../src/sandbox.js';
import {
  defaultSettings,
  loadSettings,
  saveCredentials,
  saveSettings,
  writePrivateJson,
  type CircleSettings,
} from '../../../src/settings.js';
import { formatCertificatePrompt } from '../../../src/tls_trust.js';
import { buildTools } from '../../../src/tools.js';
import { transcriptRows } from '../../../src/tui/render.js';
import { extensionRows, resultRows } from '../../../src/tui/tool_rows.js';
import { emptyUsage } from '../../../src/types.js';
import { gate, scratch, until } from '../../helpers.js';
import { hubStub } from '../../hub-components-stub.js';
import { mcpStub } from '../../mcp-stub.js';
import { browser } from '../../story/support/fake-hub.js';
import {
  storySession,
  submit,
  toolUser,
  withHubExtension,
  type Story,
} from '../../story/support/session.js';
import { tlsCertificates } from '../../tls-certificates.mjs';

type Context = { after(fn: () => void | Promise<void>): void };

/** Saves settings that name a model and its key, which /reload asks for. */
function saveReady(settings: CircleSettings, home: string): void {
  settings.auth.model = 'model';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'key' }, home);
}

/** Submits a line, and gives back what the conversation says after it, without what it said before. */
async function say(story: Story, line: string): Promise<string[]> {
  story.app.state.notices.length = 0;
  await submit(story, line);
  return story.app.state.notices.slice();
}

const cases: Record<
  string,
  (t: Context, repo: string) => unknown | Promise<unknown>
> = {
  async serversThatFail(t) {
    const { key, cert } = tlsCertificates(scratch(t), '127.0.0.1');
    const secure = await hubStub(t, {
      tls: { key: String(key), cert: String(cert) },
    });
    const refusing = await mcpStub(t, {
      refuse: () => ({
        status: 401,
        body: `${'A token is needed. '.repeat(12)}END`,
      }),
    });
    const stopped = await mcpStub(t);
    await stopped.pause();
    const missing = await mcpStub(t, {
      refuse: () => ({ status: 404, body: '' }),
    });
    const story = await storySession(t, [], { integrations: true });
    story.runtime.mcp.connectWaitsMs = [];
    const down = { type: 'http', url: stopped.url };
    saveReady(
      {
        ...loadSettings(story.home),
        mcpServers: {
          Hub: { type: 'http', url: secure.mcpUrl },
          Secure: { type: 'http', url: secure.mcpUrl },
          Refusing: {
            type: 'http',
            url: refusing.url,
            headers: { Authorization: 'Bearer wrong' },
          },
          Missing: { type: 'http', url: missing.url },
          Socket: { type: 'ws', url: stopped.url.replace('http', 'ws') },
          Down: down,
          Off: { ...down, enabled: false },
        },
      },
      story.home,
    );
    const said: Record<string, string[]> = {};
    for (const line of [
      '/reload',
      '/mcp reload',
      '/mcp reconnect Secure',
      '/mcp reconnect Down',
      '/mcp reconnect all',
      '/mcp reconnect Off',
      '/mcp disconnect Off',
      '/mcp disconnect Nobody',
      '/mcp reconnect',
      '/mcp bogus',
    ])
      said[line] = await say(story, line);
    const without = loadSettings(story.home);
    delete without.mcpServers.Down;
    without.mcpServers.Socket = { ...down, enabled: false };
    saveSettings(without, story.home);
    said['/mcp reconnect all, with Down taken out and Socket off'] = await say(
      story,
      '/mcp reconnect all',
    );
    delete without.mcpServers.Missing;
    saveSettings(without, story.home);
    said['/mcp reconnect Missing, taken out'] = await say(
      story,
      '/mcp reconnect Missing',
    );
    const certificate = story.runtime.mcp.status.find(
      (row) => row.name === 'Secure',
    )!.certificate!;
    return {
      said: JSON.parse(
        JSON.stringify(said)
          .replaceAll(certificate.fingerprint256, '<fingerprint>')
          .replaceAll(secure.address, '<secure>')
          .replaceAll(new URL(stopped.url).host, '<down>')
          .replaceAll('A token is needed. '.repeat(12), '<long answer> '),
      ),
      cardShowsTheSameFingerprint: formatCertificatePrompt(
        certificate,
      ).includes(certificate.fingerprint256),
    };
  },

  async serversThatFailAtStart(t) {
    const refusing = await mcpStub(t, {
      refuse: () => ({ status: 401, body: 'no' }),
    });
    const settings = defaultSettings();
    const headers = { Authorization: 'Bearer wrong' };
    settings.mcpServers = {
      Refusing: { type: 'http', url: refusing.url, headers },
      Off: { type: 'http', url: refusing.url, enabled: false },
    };
    const home = scratch(t);
    saveReady(settings, home);
    const reply = { id: 'a1', role: 'assistant' as const, content: 'ok' };
    const story = await storySession(t, [{ message: reply }], {
      home,
      settings,
      integrations: true,
    });
    const first = story.runtime.session.id;
    const atStart = story.app.state.notices.slice();
    await submit(story, 'hello');
    await submit(story, '/new');
    const inTheNext = story.app.state.notices.map((text) =>
      text.replaceAll(story.app.runtime!.session.id, '<next>'),
    );
    await submit(story, `/resume ${first}`);
    return {
      atStart,
      inTheNext,
      backInTheFirst: story.app.state.notices.map((text) =>
        text.replaceAll(first, '<first>'),
      ),
    };
  },

  async hubDisconnectAndLogout(t) {
    const hub = await hubStub(t, {
      components: [{ id: 'bed-manager', title: 'Beds' }],
      tools: {
        '': [{ name: 'ping', inputSchema: { type: 'object' } }],
        'bed-manager': [{ name: 'beds', inputSchema: { type: 'object' } }],
      },
    });
    const home = scratch(t);
    const settings = withHubExtension(home);
    const entry = { type: 'http', url: hub.mcpUrl };
    settings.mcpServers = {
      Hub: entry,
      'Hub-bed-manager': {
        ...entry,
        url: hub.componentUrl('bed-manager'),
        sign_in_of: 'Hub',
        title: 'Beds',
        hub_component: 'bed-manager',
        enabled: true,
        trust_annotations: true,
      },
    };
    saveReady(settings, home);
    const { access, refresh } = hub.issue();
    writePrivateJson(join(home, 'mcp-auth.json'), {
      servers: {
        [hub.mcpUrl]: {
          tokens: {
            access_token: access,
            refresh_token: refresh,
            token_type: 'Bearer',
          },
          grant_id: 'grant-1',
          discovery: {
            authorizationServerUrl: hub.origin,
            authorizationServerMetadata: {
              revocation_endpoint: `${hub.origin}/revoke`,
            },
          },
        },
      },
    });
    const story = await storySession(t, [], {
      home,
      settings,
      integrations: true,
    });
    // No page of a sign-in opens in a browser: the Hub waits until the last of these is followed
    const pages: string[] = [];
    Object.assign(
      (story.runtime.mcp as never as { services: object }).services,
      {
        openUrl: async (url: string) => void pages.push(url),
      },
    );
    await until(() => story.runtime.mcp.serverNames().length === 2);
    const steps: unknown[] = [];
    // What the Hub is asked to revoke, and the paths it fails at
    let revoked = 0;
    let fails: [path: string, status: number] | undefined;
    hub.redirect = (path) => {
      if (path === '/revoke') revoked++;
      return path === fails?.[0]
        ? { status: fails[1], location: '' }
        : undefined;
    };
    const { mcp } = story.runtime;
    const show = (lines: string[]) =>
      steps.push([
        ...lines.map((text) => text.replaceAll(hub.origin, '<hub>')),
        ...mcp.status
          .map((row) => `${row.name}: ${row.error || 'connected'}`)
          .sort(),
      ]);
    const step = async (line: string) => show(await say(story, line));
    await step('/mcp disconnect Hub-bed-manager');
    await step('/mcp reconnect Hub');
    await step('/mcp reconnect Hub-bed-manager');
    await step('/mcp disconnect Hub');
    await step('/mcp disconnect Hub');
    await step('/mcp');
    await step('/mcp reconnect all');
    await step('/mcp reconnect Hub');
    await step('/hub logout');
    steps.push(`asked to revoke: ${revoked}`);
    await step('/hub logout');
    // A sign-in by user name keeps no metadata; the entry has a token of its own besides
    const own = loadSettings(home);
    const headers = { Authorization: `Bearer ${access}` };
    own.mcpServers.Hub = { ...own.mcpServers.Hub, headers };
    saveSettings(own, home);
    for (const failing of [
      undefined,
      ['/.well-known/oauth-authorization-server', 500],
      ['/revoke', 503],
    ] as (typeof fails)[]) {
      savePluginLoginTokens(home, hub.mcpUrl, {
        token: access,
        username: 'ann',
      });
      fails = failing;
      await step('/hub logout');
    }
    steps.push(`asked to revoke: ${revoked}`);
    fails = undefined;
    await step('/hub foo');
    // Without any sign-in the Hub waits for one in the browser, and its component with it
    own.mcpServers.Hub = { ...own.mcpServers.Hub, headers: undefined };
    saveSettings(own, home);
    await step('/mcp reconnect Hub');
    await step('/mcp reconnect Hub');
    await step('/mcp reconnect Hub-bed-manager');
    await step('/reload');
    await step('/mcp reconnect all');
    await step('/mcp disconnect Hub');
    await step('/mcp reconnect Hub');
    story.app.state.notices.length = 0;
    await browser([])(pages.at(-1)!);
    await until(() => mcp.serverNames().length === 2);
    show(['signed in on the page', ...story.app.state.notices]);
    // Disconnected again while its component is still being connected
    await step('/mcp disconnect Hub');
    const answering = gate();
    const before = hub.requests.length;
    const component = new URL(hub.componentUrl('bed-manager')).pathname;
    const asked = () =>
      hub.requests.slice(before).some((request) => request.path === component);
    hub.hold = ({ path }) =>
      path === component ? answering.promise : undefined;
    const reconnecting = story.app.submit('/mcp reconnect Hub');
    await until(asked);
    await step('/mcp disconnect Hub');
    answering.resolve();
    await reconnecting;
    show(['and after the component answered', ...story.app.state.notices]);
    // A sign-in by user name that ended asks for the password: no failure
    savePluginLoginTokens(home, hub.mcpUrl, { token: 'old', username: 'ann' });
    for (const line of ['/reload', '/mcp reload']) {
      story.app.state.notices.length = 0;
      await story.app.submit(line);
      await until(() => Boolean(story.app.state.dialog));
      const { title, body } = story.app.state.dialog!;
      show([
        ...story.app.state.notices.filter((text) => /^[›✖]/.test(text)),
        `${title}: ${body}`,
      ]);
      story.press('escape');
      await until(() => !story.app.state.dialog);
    }
    return steps;
  },

  async cutShortByThePerson(t) {
    // The pack list is still being read when the server is disconnected
    const hub = await hubStub(t);
    const listing = gate();
    hub.hold = ({ method }) =>
      method === 'tools/call' ? listing.promise : undefined;
    // Two servers that fail until they are connected again; one of them then keeps a command waiting
    let down = true;
    let waiting = { at: '', asked: 0, answer: gate() };
    const server = (name: string) =>
      mcpStub(t, {
        tools: [{ name: 'run', inputSchema: { type: 'object' } }],
        refuse: () => (down ? { status: 403, body: 'no' } : undefined),
        hold: () =>
          waiting.at === name
            ? (waiting.asked++, waiting.answer.promise)
            : undefined,
      });
    const [first, second] = [await server('First'), await server('Second')];
    const settings = defaultSettings();
    const headers = { Authorization: `Bearer ${hub.issue().access}` };
    settings.mcpServers = {
      Hub: { type: 'http', url: hub.mcpUrl, headers },
      First: { type: 'http', url: first.url },
      Second: { type: 'http', url: second.url },
    };
    const home = scratch(t);
    saveReady(settings, home);
    const story = await storySession(t, [], {
      home,
      settings,
      integrations: true,
    });
    await until(() =>
      hub.requests.some(({ method }) => method === 'tools/call'),
    );
    const disconnected = await say(story, '/mcp disconnect Hub');
    listing.resolve();
    const { localToolsSyncs } = story.runtime as never as {
      localToolsSyncs: Map<string, unknown>;
    };
    await until(() => !localToolsSyncs.size);
    disconnected.push(
      ...story.app.state.notices.filter((text) => /^Local tools/.test(text)),
    );
    /** `/mcp reconnect all` waits at one server when another command is given. */
    const meanwhile = async (at: string, command: string, failed: string[]) => {
      down = true;
      for (const name of failed) await story.runtime.reloadMcpServer(name);
      down = false;
      waiting = { at, asked: 0, answer: gate() };
      story.app.state.notices.length = 0;
      const all = story.app.submit('/mcp reconnect all');
      await until(() => waiting.asked > 0);
      let done = false;
      const other = story.app.submit(command).then(() => (done = true));
      await until(() => done || waiting.asked > 1);
      waiting.answer.resolve();
      await Promise.all([all, other]);
      return story.app.state.notices
        .filter((text) => !text.startsWith('›'))
        .sort();
    };
    const both = ['First', 'Second'];
    return {
      disconnected,
      reconnectedItself: await meanwhile('First', '/mcp reconnect First', both),
      notYetTried: await meanwhile('First', '/mcp disconnect Second', both),
      alreadyBack: await meanwhile('Second', '/mcp disconnect First', both),
      theOnlyOne: await meanwhile('First', '/mcp reconnect First', ['First']),
    };
  },

  async foldedOutput(t) {
    const { app } = await storySession(t);
    const call = { id: 'c1', name: 'execute', args: { command: 'run' } };
    const result = (content: string, width: number) =>
      resultRows(
        call,
        { id: 'm1', role: 'tool', tool_call_id: 'c1', content },
        { width, expanded: false },
      );
    const draw = {
      result,
      job: (text: string, width: number) =>
        result(
          `${text}\n\nCommand continues in background: j1 · running · do not poll or sleep.`,
          width,
        ),
      extension: (text: string, width: number) =>
        extensionRows(text.split('\n'), call, { width, expanded: false })!,
      shell: (output: string, width: number) =>
        transcriptRows(
          {
            ...app.state,
            messages: [],
            welcome: [],
            userShells: [
              {
                id: 's',
                sessionId: 's',
                command: 'run',
                output,
                status: 'done',
                quiet: false,
              },
            ],
          },
          width,
        ),
    };
    /** The counts a fold shows, without the spaces, which a narrow screen breaks at. */
    const counts = (rows: string[], width: number): string => {
      const plain = rows.map(stripAnsi);
      if (plain.some((row) => Array.from(row).length > width))
        return 'too wide';
      return (
        plain
          .join('')
          .replace(/\s/g, '')
          .match(/…\+.*?ctrl\+o/g)
          ?.join(' ') ?? 'nothing folded'
      );
    };
    const many = Array.from({ length: 9 }, () => 'four').join('\n');
    const long = ['x'.repeat(12_911), ...Array(8).fill('four')].join('\n');
    return Object.fromEntries(
      Object.entries(draw).map(([kind, rows]) => [
        kind,
        {
          short: counts(rows('one\ntwo\nthree\n', 100), 100),
          many: [100, kind === 'job' ? 30 : 20].map((width) =>
            counts(rows(many, width), width),
          ),
          ...(kind === 'extension'
            ? {}
            : { long: counts(rows(long, 100), 100) }),
        },
      ]),
    );
  },

  async promptWhileToolsSync(t) {
    const answering = gate();
    const called = gate();
    const story = await storySession(t, [
      async () => {
        called.resolve();
        await answering.promise;
        return {
          message: { id: 'a1', role: 'assistant', content: 'ok' },
          usage: emptyUsage(),
        };
      },
      { message: { id: 'a2', role: 'assistant', content: 'ok' } },
    ]);
    const { app, runtime } = story;
    let rows: string[] = [];
    story.ui.screen.render = (drawn: string[]) => (rows = drawn);
    /** How often the prompt stands in the conversation, the frame's words, and whether the frame has the rainbow. */
    const look = (prompt: string) => {
      story.ui.repaint();
      const top = rows.find((row) => stripAnsi(row).startsWith('╭──')) ?? '';
      return [
        rows.filter(
          (row, at) =>
            at !== app.state.promptLink?.row &&
            stripAnsi(row).startsWith(` › ${prompt}`),
        ).length,
        stripAnsi(top)
          .replace(/^╭─+|─+╮?\s*$/g, '')
          .replace(/(?<=· )\ds/, '<seconds>'),
        new Set(top.match(/\x1b\[[\d;]+m/g)).size > 5 ? 'rainbow' : 'still',
      ];
    };
    let sync = gate();
    let failure: Error | undefined;
    const tell = (payload: Record<string, unknown>) =>
      runtime.bus.emit('info', { payload });
    (
      runtime.harness as unknown as {
        options: { beforeRun: () => Promise<void> };
      }
    ).options.beforeRun = async () => {
      tell({ local_tools_syncing: ['Hub'] });
      await sync.promise;
      tell({ local_tools_syncing: [] });
      if (failure) throw failure;
    };
    // The clock of an earlier turn is not this one's
    app.state.started = Date.now() - 600_000;
    const first = app.submit('run hub tools');
    await until(() => Boolean(app.state.busyLocalTools?.length));
    const whileSyncing = look('run hub tools');
    tell({
      model_notice: { event: 'retry', kind: 'timeout', attempt: 2, max: 10 },
    });
    const whileRetrying = look('run hub tools')[1];
    sync.resolve();
    await called.promise;
    const whileAnswering = look('run hub tools');
    answering.resolve();
    await first;
    const afterwards = look('run hub tools');
    sync = gate();
    failure = new Error('sync failed');
    const second = app.submit('fail me');
    sync.resolve();
    await second;
    const afterFailure = look('fail me')[0];
    // A turn that no one submitted, as the one a job's notice begins, long after the last
    sync = gate();
    failure = undefined;
    app.state.started = Date.now() - 600_000;
    const third = runtime.harness.run('a job ended');
    await until(() => Boolean(app.state.busyLocalTools?.length));
    const whileSyncingUnasked = look('a job ended')[1];
    sync.resolve();
    await third;
    return {
      whileSyncing,
      whileRetrying,
      whileAnswering: [whileAnswering[0], whileAnswering[2]],
      afterwards: afterwards[0],
      afterFailure,
      whileSyncingUnasked,
    };
  },

  async longProgress(t) {
    const words = `task working · ${'step '.repeat(50)}TAIL`;
    const answering = gate();
    const server = await mcpStub(t, {
      tools: [{ name: 'run', inputSchema: { type: 'object' } }],
      before: (request) =>
        request.message?.method === 'tools/call'
          ? [
              {
                method: 'notifications/progress',
                params: {
                  progressToken: request.message.params?._meta?.progressToken,
                  progress: 1,
                  message: words,
                },
              },
            ]
          : undefined,
      hold: (request) =>
        request.message?.method === 'tools/call'
          ? answering.promise
          : undefined,
    });
    const settings = defaultSettings();
    settings.mcpServers = { Hub: { type: 'http', url: server.url } };
    const story = await storySession(t, toolUser('mcp__Hub__run'), {
      settings,
      integrations: true,
    });
    const running = submit(story, 'go');
    await until(() => story.screen().includes('task working'));
    const screen = story.screen();
    answering.resolve();
    await running;
    const from = screen.indexOf('1 · task working');
    return {
      whole: screen
        .slice(from, screen.indexOf('TAIL') + 4)
        .replace(/\s+/g, ' ')
        .endsWith(words),
      underTheCall: /mcp__Hub__run\(.*\)\s*\n\s+⎿ 1 · task working/.test(
        screen,
      ),
    };
  },

  async userNameIsNoSecret(t) {
    const hub = await hubStub(t);
    hub.accounts.set('ann', 'pass');
    const home = scratch(t);
    const story = await storySession(t, [], {
      home,
      settings: withHubExtension(home),
      integrations: true,
    });
    // Each card is first answered with nothing, which it does not take
    const answers: Record<string, string[]> = {
      name: ['', 'ann'],
      password: ['', 'pass'],
    };
    const { seen } = await submit(story, `/hub login ${hub.address}`, {
      answer: (card) => ({
        secret:
          answers[/password/.test(card.text) ? 'password' : 'name']!.shift()!,
      }),
    });
    return {
      cards: seen.map(({ title, options, text }) => [
        title,
        ...options,
        ...(text.match(/[^"]*can't be empty\./) ?? []),
        /secret/i.test(text) ? 'says secret' : 'says no secret',
      ]),
      connected: story.runtime.mcp.isConnected('Hub'),
    };
  },

  async packWithoutTools(t) {
    const script = 'export default function demo() {}\n';
    const sha256 = (text: string) =>
      createHash('sha256').update(text).digest('hex');
    const path = 'workflows/demo.js';
    const manifest = JSON.stringify({
      schema: 'pack@1',
      id: 'demo-workflows',
      version: '1.0.0',
      files: [{ path, sha256: sha256(script), size: script.length }],
    });
    const installed = await installPack({
      url: 'http://127.0.0.1/mcp',
      token: 'token',
      ref: 'demo-workflows@1.0.0',
      root: scratch(t),
      fetcher: (async (url: string) =>
        new Response(String(url).endsWith(path) ? script : manifest)) as never,
    });
    return existsSync(join(installed.directory, path));
  },

  async localSkillsSpeakEnglish(t, repo) {
    const home = scratch(t);
    const install = buildTools(new Sandbox(home), {
      localSkills: {
        home,
        settings: defaultSettings,
        secrets: () => ({}),
        variables: () => ({}),
      },
    }).find((tool) => tool.name === 'skill_install')!;
    const source = readFileSync(join(repo, 'src/local_skills.ts'), 'utf8');
    return {
      hanInSource:
        source.match(/[\p{Script=Han}\u3000-\u303f\uff00-\uffef]+/gu) ?? [],
      refused: await install
        .run({ server: 'Hub', pack: 'demo@1.0.0' }, {
          signal: new AbortController().signal,
        } as never)
        .then(String, (error: Error) => error.message),
    };
  },
};

export async function run(
  input: unknown,
  row: { repo: string },
): Promise<unknown> {
  const [name] = input as [string];
  const undo: (() => void | Promise<void>)[] = [];
  try {
    return await cases[name]!({ after: (fn) => undo.push(fn) }, row.repo);
  } finally {
    for (const fn of undo.reverse()) await fn();
  }
}
